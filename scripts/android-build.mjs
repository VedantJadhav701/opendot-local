// Builds the OpenDot Android app and puts it where the laptop serves it to phones (public/opendot.apk).
// Needs the Android SDK and a Java runtime (Android Studio has both), and android/keystore.properties
// for the signing key (kept out of the repository; see android/app/build.gradle.kts).
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";

const root = path.resolve(import.meta.dirname, "..");
const android = path.join(root, "android");
const env = { ...process.env };

if (!env.JAVA_HOME) {
  const studio = ["C:/Program Files/Android/Android Studio/jbr", "/Applications/Android Studio.app/Contents/jbr/Contents/Home", "/opt/android-studio/jbr"].find((p) =>
    fs.existsSync(p),
  );
  if (!studio) throw new Error("Set JAVA_HOME, or install Android Studio (it brings its own Java).");
  env.JAVA_HOME = studio;
}
if (!fs.existsSync(path.join(android, "keystore.properties"))) {
  throw new Error("android/keystore.properties is missing: it names the key the app is signed with. Without the same key, phones cannot update the app.");
}

const windows = process.platform === "win32";
const gradle = ["assembleRelease", "--console=plain"];
if (windows) execFileSync("cmd.exe", ["/d", "/c", path.join(android, "gradlew.bat"), ...gradle], { cwd: android, env, stdio: "inherit" });
else execFileSync(path.join(android, "gradlew"), gradle, { cwd: android, env, stdio: "inherit" });

const apk = path.join(android, "app/build/outputs/apk/release/app-release.apk");
fs.copyFileSync(apk, path.join(root, "public/opendot.apk"));
console.log(`Phone app ready: public/opendot.apk (${(fs.statSync(apk).size / 1024).toFixed(0)} KB)`);
