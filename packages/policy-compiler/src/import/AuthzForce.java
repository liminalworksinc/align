// Runs AuthzForce (org.ow2.authzforce: authzforce-ce-core-pdp-engine and -io-xacml-json 21.2.0, from Maven Central) over the
// folders that fuzz-xacml.mjs writes. Used only to check the importer; the package does not need it.
//   javac -cp "LIB/*" AuthzForce.java && java -cp "LIB/*:." AuthzForce DIR ANSWERS
import java.io.*; import java.nio.file.*; import java.util.*;
import org.ow2.authzforce.core.pdp.impl.*; import org.ow2.authzforce.core.pdp.impl.io.*; import org.ow2.authzforce.core.pdp.api.io.*;
import oasis.names.tc.xacml._3_0.core.schema.wd_17.*; import org.ow2.authzforce.xacml.Xacml3JaxbHelper;
public class AuthzForce { public static void main(String[] a) throws Exception {
 PrintStream out=new PrintStream(new FileOutputStream(a[1]),false,"UTF-8");
 File[] ds=new File(a[0]).listFiles(File::isDirectory); Arrays.sort(ds);
 for(File d:ds){ PdpEngineInoutAdapter<Request,Response> pdp=null;
  try{ String root=Files.readString(d.toPath().resolve("root.txt")).trim(); File c=new File(d,"pdp.xml");
   Files.writeString(c.toPath(),"<pdp xmlns=\"http://authzforce.github.io/core/xmlns/pdp/8\" xmlns:xsi=\"http://www.w3.org/2001/XMLSchema-instance\" version=\"8.0\" xPathEnabled=\"true\"><policyProvider id=\"p\" xsi:type=\"StaticPolicyProvider\"><policyLocation>"+new File(d,"policy.xml").toURI()+"</policyLocation></policyProvider><rootPolicyRef>"+root+"</rootPolicyRef></pdp>");
   pdp=PdpEngineAdapters.newXacmlJaxbInoutAdapter(PdpEngineConfiguration.getInstance(c.getPath()));
  }catch(Throwable t){ Throwable x=t; while(x.getCause()!=null)x=x.getCause(); out.println(d.getName()+"\t*\tINVALID "+(t+" / "+x).replaceAll("\\s+"," ")); continue; }
  File[] qs=d.listFiles((p,n)->n.startsWith("q")); Arrays.sort(qs);
  for(File q:qs){ String r; try{ Request rq=(Request)Xacml3JaxbHelper.createXacml3Unmarshaller().unmarshal(q); List<Result> l=pdp.evaluate(rq).getResults(); r=l.size()==1?l.get(0).getDecision().value()+(l.get(0).getStatus()!=null&&l.get(0).getStatus().getStatusCode()!=null?" "+l.get(0).getStatus().getStatusCode().getValue():""):l.size()+" results"; }catch(Throwable t){ r="ERROR "+t.toString().replaceAll("\\s+"," "); }
   out.println(d.getName()+"\t"+q.getName()+"\t"+r); }
  pdp.close(); }
 out.close(); } }
