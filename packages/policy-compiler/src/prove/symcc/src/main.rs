// Second opinion for Cedar: asks Cedar's own symbolic compiler, whose method is proved in Lean, whether each policy of an
// artifact matches the same requests as the policy written straight from the approved rule, and that it never gives an error.
// Usage: cedar-second-opinion SCHEMA ARTIFACT WANTED [ID...]. The environment variable CVC5 names the cvc5 program.
// Prints one line per id: "ID same", "ID differs ACTION TYPE", "ID errors ACTION TYPE" or "ID unknown REASON".
use cedar_policy::{Policy, PolicySet, Schema};
use cedar_policy_symcc::{solver::LocalSolver, CedarSymCompiler, CompiledPolicy, CompiledSchema};
use std::collections::BTreeMap;
use std::error::Error;
use std::str::FromStr;

fn by_id(path: &str) -> Result<BTreeMap<String, Policy>, Box<dyn Error>> {
    let mut out = BTreeMap::new();
    for p in PolicySet::from_str(&std::fs::read_to_string(path)?)?.policies() {
        let id = p.annotation("id").ok_or("a policy without an id")?.to_string();
        if out.insert(id, p.clone()).is_some() {
            return Err("a repeated id".into());
        }
    }
    Ok(out)
}

#[tokio::main(flavor = "current_thread")]
async fn main() -> Result<(), Box<dyn Error>> {
    let args: Vec<String> = std::env::args().skip(1).collect();
    let (schema, _) = Schema::from_cedarschema_str(&std::fs::read_to_string(&args[0])?)?;
    let (made, wanted) = (by_id(&args[1])?, by_id(&args[2])?);
    let compiled = CompiledSchema::new(&schema)?;
    let limit = "--tlimit-per=20000";
    let fresh = || -> Result<_, Box<dyn Error>> { Ok(CedarSymCompiler::new(LocalSolver::cvc5_with_args([limit])?)?) };
    let mut solver = fresh()?;
    for (id, want) in &wanted {
        if args.len() > 3 && !args[3..].contains(id) {
            continue;
        }
        let Some(have) = made.get(id) else {
            println!("{id} unknown missing");
            continue;
        };
        let mut said = format!("{id} same");
        if have.effect() != want.effect() {
            said = format!("{id} unknown effect");
        } else {
            for env in schema.request_envs() {
                let pair = (CompiledPolicy::compile(have, &env, &compiled), CompiledPolicy::compile(want, &env, &compiled));
                let place = format!("{} {}", env.action(), env.resource());
                let (a, b) = match pair {
                    (Ok(a), Ok(b)) => (a, b),
                    (Err(e), _) | (_, Err(e)) => {
                        said = format!("{id} unknown {}", e.to_string().replace('\n', " "));
                        break;
                    }
                };
                match (solver.check_never_errors_opt(&a).await, solver.check_matches_equivalent_opt(&a, &b).await) {
                    (Ok(true), Ok(true)) => {}
                    (Ok(false), _) => said = format!("{id} errors {place}"),
                    (_, Ok(false)) => said = format!("{id} differs {place}"),
                    (Err(e), _) | (_, Err(e)) => {
                        // A solver that gave up on one policy may be gone, so the next policy gets a new one.
                        said = format!("{id} unknown {}", e.to_string().replace('\n', " "));
                        solver = fresh()?;
                    }
                }
                if !said.ends_with(" same") {
                    break;
                }
            }
        }
        println!("{said}");
    }
    Ok(())
}
