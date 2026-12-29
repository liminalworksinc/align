import java.io.*;
import java.nio.file.*;
import java.util.*;
import org.wso2.balana.*;
import org.wso2.balana.ctx.*;
import org.wso2.balana.finder.*;
import org.wso2.balana.finder.impl.*;

// Asks WSO2 Balana, which still reads XACML 1.0, 1.1 and 2.0. Arguments: a folder and the file to write.
// Each sub-folder holds policy.xml and requests q*.xml. Prints folder, request and decision, with tabs between.
public class Balana {
  public static void main(String[] a) throws Exception {
    PrintStream out = new PrintStream(new FileOutputStream(a[1]), false, "UTF-8");
    File[] dirs = new File(a[0]).listFiles(File::isDirectory);
    Arrays.sort(dirs);
    for (File d : dirs) {
      PDP pdp;
      try {
        FileBasedPolicyFinderModule module = new FileBasedPolicyFinderModule(new HashSet<>(List.of(new File(d, "policy.xml").getPath())));
        PolicyFinder policies = new PolicyFinder();
        policies.setModules(new HashSet<>(List.of(module)));
        AttributeFinder attributes = new AttributeFinder();
        attributes.setModules(new ArrayList<>(List.of(new CurrentEnvModule(), new SelectorModule())));
        pdp = new PDP(new PDPConfig(attributes, policies, null, true));
        policies.init();
        if (AbstractPolicyCount.of(module) == 0) throw new IllegalArgumentException("the policy was not loaded");
      } catch (Throwable t) {
        out.println(d.getName() + "\t*\tINVALID " + t.toString().replaceAll("\\s+", " "));
        continue;
      }
      File[] qs = d.listFiles((p, n) -> n.startsWith("q"));
      Arrays.sort(qs);
      for (File q : qs) {
        String r;
        try {
          Set<AbstractResult> l = pdp.evaluate(RequestCtxFactory.getFactory().getRequestCtx(Files.readString(q.toPath()).trim())).getResults();
          AbstractResult x = l.iterator().next();
          int c = x.getDecision();
          r = l.size() != 1 ? l.size() + " results" : (c == 0 ? "Permit" : c == 1 ? "Deny" : c == 3 ? "NotApplicable" : "Indeterminate") + (x.getStatus() == null || x.getStatus().getMessage() == null ? "" : " " + x.getStatus().getMessage().replaceAll("\\s+", " "));
        } catch (Throwable t) {
          r = "ERROR " + t.toString().replaceAll("\\s+", " ");
        }
        out.println(d.getName() + "\t" + q.getName() + "\t" + r);
      }
    }
    out.close();
  }
}
class AbstractPolicyCount {
  static int of(Object module) throws Exception {
    var f = module.getClass().getDeclaredField("policies");
    f.setAccessible(true);
    return ((Map<?, ?>) f.get(module)).size();
  }
}
