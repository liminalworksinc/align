// "Continue with Google" through Firebase (docs/v2/FIREBASE.md). Google's window opens on Firebase's own page; this
// page gets two tokens back and hands them to the server, which checks them (lib/v2/firebase.ts). The browser keeps
// neither: Firebase's sign-in lives in memory and ends here, and Align's own session cookie takes over.
export interface FirebaseWeb {
  projectId: string;
  apiKey: string;
  authDomain: string;
}
export interface GoogleTokens {
  idToken: string;
  refreshToken: string;
}

const library = () => Promise.all([import("@firebase/app"), import("@firebase/auth")]);
/** Load the library when the page opens: a browser blocks a window that opens too long after the click. */
export function preloadFirebase() {
  void library().catch(() => undefined);
}

const words: Record<string, string> = {
  "auth/popup-blocked": "Your browser blocked Google's window. Allow pop-ups for this page, then try again.",
  "auth/popup-closed-by-user": "Google's window closed before the sign-in finished. Try again and choose an account.",
  "auth/network-request-failed": "Google could not be reached. Check your connection, then try again.",
  "auth/unauthorized-domain": "This address is not on the Firebase project's list of allowed domains, so Google sign-in can't run here.",
  "auth/operation-not-allowed": "Google sign-in is not turned on in the Firebase project yet.",
  "auth/configuration-not-found": "Google sign-in is not turned on in the Firebase project yet.",
};

/** Open Google's window. Null when a second click replaced it. */
export async function firebaseGoogle(cfg: FirebaseWeb): Promise<GoogleTokens | null> {
  const [{ initializeApp, deleteApp }, auth] = await library();
  const app = initializeApp(cfg, `align-${Date.now()}`);
  try {
    const a = auth.initializeAuth(app, { persistence: auth.inMemoryPersistence, popupRedirectResolver: auth.browserPopupRedirectResolver });
    const provider = new auth.GoogleAuthProvider();
    provider.setCustomParameters({ prompt: "select_account" });
    const { user } = await auth.signInWithPopup(a, provider);
    return { idToken: await user.getIdToken(), refreshToken: user.refreshToken };
  } catch (e) {
    const code = (e as { code?: string }).code ?? "";
    if (code === "auth/cancelled-popup-request") return null;
    throw new Error(words[code] ?? "Google sign-in didn't work. Try again.");
  } finally {
    await deleteApp(app).catch(() => undefined);
  }
}

/** Link the Google account to the signed-in person, or renew a Google sign-in that ended. */
export async function linkFirebaseGoogle(cfg: FirebaseWeb): Promise<{ ok?: true; reauth?: string; error?: string }> {
  try {
    const tokens = await firebaseGoogle(cfg);
    if (!tokens) return {};
    const res = await fetch("/api/v2/auth/link-firebase", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(tokens), credentials: "same-origin" });
    if (res.ok) return { ok: true };
    const d = (await res.json().catch(() => ({}))) as { code?: string; message?: string };
    const message = d.message || "Linking Google didn't work. Try again.";
    return d.code === "reauth_required" ? { reauth: message } : { error: message };
  } catch (e) {
    return { error: (e as Error).message };
  }
}
