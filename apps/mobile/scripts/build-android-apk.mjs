import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";

const MOBILE_ROOT = path.resolve(import.meta.dirname, "..");
const REPO_ROOT = path.resolve(MOBILE_ROOT, "../..");
const ANDROID_DIR = path.join(MOBILE_ROOT, "android");
const GRADLE_PROPS = path.join(ANDROID_DIR, "gradle.properties");
const JAVA_HOME =
  process.env.JAVA_HOME || "/Library/Java/JavaVirtualMachines/zulu-17.jdk/Contents/Home";
const ANDROID_HOME =
  process.env.ANDROID_HOME ||
  process.env.ANDROID_SDK_ROOT ||
  path.join(process.env.HOME || "", "Library/Android/sdk");

const RELEASES_DIR = path.join(REPO_ROOT, "dist/releases");
const OUT_APK = path.join(RELEASES_DIR, "LSM.Comms-0.1.0-android-arm64.apk");

if (!fs.existsSync(ANDROID_DIR)) {
  console.log("Running expo prebuild for Android...");
  execFileSync("npx", ["expo", "prebuild", "--platform", "android", "--non-interactive"], {
    cwd: MOBILE_ROOT,
    stdio: "inherit",
    env: { ...process.env, JAVA_HOME, ANDROID_HOME },
  });
}

if (fs.existsSync(GRADLE_PROPS)) {
  let props = fs.readFileSync(GRADLE_PROPS, "utf8");
  if (/^reactNativeArchitectures=/m.test(props)) {
    props = props.replace(/^reactNativeArchitectures=.*/m, "reactNativeArchitectures=arm64-v8a");
  } else {
    props += "\nreactNativeArchitectures=arm64-v8a\n";
  }
  fs.writeFileSync(GRADLE_PROPS, props, "utf8");
  console.log("Configured gradle.properties: reactNativeArchitectures=arm64-v8a");
}

console.log("Building Android Release APK via Gradle...");
execFileSync("./gradlew", ["assembleRelease"], {
  cwd: ANDROID_DIR,
  stdio: "inherit",
  env: {
    ...process.env,
    JAVA_HOME,
    ANDROID_HOME,
    ANDROID_SDK_ROOT: ANDROID_HOME,
  },
});

const builtApk = path.join(ANDROID_DIR, "app/build/outputs/apk/release/app-release.apk");
if (!fs.existsSync(builtApk)) {
  throw new Error(`Expected APK not found at ${builtApk}`);
}

fs.mkdirSync(RELEASES_DIR, { recursive: true });
fs.copyFileSync(builtApk, OUT_APK);
console.log(`Android APK copied -> ${OUT_APK}`);
