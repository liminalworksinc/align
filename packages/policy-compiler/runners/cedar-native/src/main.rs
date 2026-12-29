//! Runs Cedar artifacts in the native Cedar engine. Jobs are JSON lines on standard input: {policies, schema, cases, out},
//! where cases is a list of files, read one at a time.
//! Each case line is what cedar.adapter.mjs gives for one request, or null for a malformed request.
use cedar_policy::{ActionConstraint, Authorizer, Context, Decision, Effect, Entities, EntityUid, PolicyId, PolicySet, Request, Schema, ValidationMode, Validator};
use serde_json::{json, Value};
use std::collections::HashMap;
use std::io::{BufRead, Write};
use std::str::FromStr;
use std::sync::atomic::{AtomicUsize, Ordering};

type R<T> = Result<T, String>;
fn e<X: std::fmt::Display>(x: X) -> String {
    x.to_string()
}

/// The policies are kept per action: Cedar tries every policy it is given, and one whose scope names other actions can
/// never apply. The schema has no action groups, so the names in the scope are the whole story.
struct Loaded {
    schema: Schema,
    by_action: HashMap<EntityUid, (PolicySet, PolicySet)>,
}

fn load(policies: &str, schema: &str) -> R<Loaded> {
    let schema = Schema::from_cedarschema_str(schema).map_err(e)?.0;
    let parsed = PolicySet::from_str(policies).map_err(e)?;
    if parsed.templates().count() > 0 {
        return Err("templates are not expected".into());
    }
    let mut all = PolicySet::new();
    let mut by_action: HashMap<EntityUid, (PolicySet, PolicySet)> = schema.actions().map(|a| (a.clone(), Default::default())).collect();
    for p in parsed.policies() {
        let id = p.annotation("id").filter(|x| !x.is_empty()).ok_or("a policy id is missing")?;
        let p = p.new_id(PolicyId::new(id));
        let named = match p.action_constraint() {
            ActionConstraint::Any => None,
            ActionConstraint::Eq(a) => Some(vec![a]),
            ActionConstraint::In(l) => Some(l),
        };
        for (a, (every, permits)) in by_action.iter_mut() {
            if named.as_ref().map_or(true, |l| l.contains(a)) {
                every.add(p.clone()).map_err(e)?;
                if p.effect() == Effect::Permit {
                    permits.add(p.clone()).map_err(e)?;
                }
            }
        }
        all.add(p).map_err(e)?;
    }
    let t = std::time::Instant::now();
    let v = Validator::new(schema.clone()).validate(&all, ValidationMode::Strict);
    if !v.validation_passed() {
        return Err(format!("validation: {}", v.validation_errors().take(3).map(e).collect::<Vec<_>>().join("; ")));
    }
    if std::env::var_os("POLC_TIMES").is_some() {
        eprintln!("validated {} policies in {} ms", all.policies().count(), t.elapsed().as_millis());
    }
    Ok(Loaded { schema, by_action })
}

fn uid(v: &Value) -> R<EntityUid> {
    EntityUid::from_json(json!({"type": v["type"], "id": v["id"]})).map_err(e)
}

fn one(l: &Loaded, line: &str) -> R<Value> {
    let c: Value = serde_json::from_str(line).map_err(e)?;
    if c.is_null() {
        return Ok(json!({"result": {"decision": "deny", "status": "malformed", "reasons": []}, "fired": {"permit": [], "forbid": [], "status": "malformed"}}));
    }
    if let Some(x) = c["adapterError"].as_str() {
        return Err(x.to_string());
    }
    let action = uid(&c["action"])?;
    let (all, permits) = l.by_action.get(&action).ok_or("the schema has no such action")?;
    let context = Context::from_json_value(c["context"].clone(), Some((&l.schema, &action))).map_err(e)?;
    let request = Request::new(uid(&c["principal"])?, action, uid(&c["resource"])?, context, Some(&l.schema)).map_err(e)?;
    // Without the schema, because with it Cedar adds every action of the schema to the entities, for every request. The
    // adapter has already checked each attribute's name and type.
    let entities = Entities::from_json_value(c["entities"].clone(), None).map_err(e)?;
    let ask = |set: &PolicySet| -> R<(Decision, Vec<String>)> {
        let r = Authorizer::new().is_authorized(&request, set, &entities);
        if let Some(x) = r.diagnostics().errors().next() {
            return Err(e(x));
        }
        let mut ids: Vec<String> = r.diagnostics().reason().map(|p| p.to_string()).collect();
        ids.sort();
        Ok((r.decision(), ids))
    };
    // A deny names the forbids that fired, and an allow names the permits, so a second question is needed only for the
    // permits that a forbid overrides.
    let (decision, reasons) = ask(all)?;
    let (permit, forbid) = if decision == Decision::Allow {
        (reasons.clone(), vec![])
    } else if reasons.is_empty() {
        (vec![], vec![])
    } else {
        (ask(permits)?.1, reasons.clone())
    };
    let word = if decision == Decision::Allow { "permit" } else { "deny" };
    Ok(json!({"result": {"decision": word, "status": "ok", "reasons": reasons}, "fired": {"permit": permit, "forbid": forbid, "status": "ok"}}))
}

fn answer(l: &Loaded, text: &str) -> Vec<String> {
    let lines: Vec<&str> = text.split('\n').filter(|x| !x.is_empty()).collect();
    let next = AtomicUsize::new(0);
    let mut out = vec![String::new(); lines.len()];
    let threads = std::thread::available_parallelism().map_or(1, |n| n.get());
    let parts: Vec<Vec<(usize, String)>> = std::thread::scope(|s| {
        let work = || {
            let mut mine = vec![];
            loop {
                let i = next.fetch_add(1, Ordering::Relaxed);
                if i >= lines.len() {
                    return mine;
                }
                mine.push((i, one(l, lines[i]).unwrap_or_else(|x| json!({"error": x})).to_string()));
            }
        };
        // Deeply nested conditions need more than the default stack.
        let hs: Vec<_> = (0..threads).map(|_| std::thread::Builder::new().stack_size(64 << 20).spawn_scoped(s, work).expect("thread")).collect();
        hs.into_iter().map(|h| h.join().expect("worker")).collect()
    });
    for (i, s) in parts.into_iter().flatten() {
        out[i] = s;
    }
    out
}

fn job(j: &Value) -> R<Vec<String>> {
    let read = |v: &Value| std::fs::read_to_string(v.as_str().unwrap_or("")).map_err(e);
    let l = load(&read(&j["policies"])?, &read(&j["schema"])?)?;
    let mut out = vec![];
    for f in j["cases"].as_array().ok_or("cases must be a list")? {
        out.extend(answer(&l, &read(f)?));
    }
    Ok(out)
}

fn main() {
    for line in std::io::stdin().lock().lines() {
        let line = line.expect("input");
        if line.is_empty() {
            continue;
        }
        let j: Value = serde_json::from_str(&line).expect("job");
        let out = std::thread::Builder::new().stack_size(256 << 20).spawn({
            let j = j.clone();
            move || job(&j)
        }).expect("thread").join().unwrap_or_else(|_| Err("the engine stopped".into()));
        let text = match out {
            Ok(v) => v.join("\n"),
            Err(x) => json!({"loadError": x}).to_string(),
        };
        let mut f = std::fs::File::create(j["out"].as_str().expect("out")).expect("out");
        writeln!(f, "{text}").expect("write");
    }
}
