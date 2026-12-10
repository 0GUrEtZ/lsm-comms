import { execFileSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const MOBILE_ROOT = path.resolve(import.meta.dirname, "..");
const REPO_ROOT = path.resolve(MOBILE_ROOT, "../..");
const ANDROID_DIR = path.join(MOBILE_ROOT, "android");
const GRADLE_PROPS = path.join(ANDROID_DIR, "gradle.properties");
const APP_JSON_PATH = path.join(MOBILE_ROOT, "app.json");
const JAVA_HOME =
  process.env.JAVA_HOME || "/Library/Java/JavaVirtualMachines/zulu-17.jdk/Contents/Home";
const ANDROID_HOME =
  process.env.ANDROID_HOME ||
  process.env.ANDROID_SDK_ROOT ||
  path.join(process.env.HOME || "", "Library/Android/sdk");

const appJson = JSON.parse(fs.readFileSync(APP_JSON_PATH, "utf8"));
const appVersion = String(appJson?.expo?.version || "0.1.0");
const pkgName = String(appJson?.expo?.android?.package || "dev.countryclub.lsmcomms");

const RELEASES_DIR = path.join(REPO_ROOT, "dist/releases");
const OUT_APK = path.join(RELEASES_DIR, `LSM.Comms-${appVersion}-android-arm64.apk`);

function parseEnvFile(filePath) {
  const out = {};
  const lines = fs.readFileSync(filePath, "utf8").split(/\r?\n/);
  for (const line of lines) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith("#")) continue;
    const eqIdx = trimmed.indexOf("=");
    if (eqIdx <= 0) continue;
    const key = trimmed.slice(0, eqIdx).trim();
    const val = trimmed.slice(eqIdx + 1).trim();
    out[key] = val;
  }
  return out;
}

function ensureSigningEnv() {
  if (
    process.env.LSM_ANDROID_KEYSTORE_PATH &&
    fs.existsSync(process.env.LSM_ANDROID_KEYSTORE_PATH)
  ) {
    return {
      LSM_ANDROID_KEYSTORE_PATH: process.env.LSM_ANDROID_KEYSTORE_PATH,
      LSM_ANDROID_KEYSTORE_PASSWORD: process.env.LSM_ANDROID_KEYSTORE_PASSWORD || "",
      LSM_ANDROID_KEY_ALIAS: process.env.LSM_ANDROID_KEY_ALIAS || "lsm-comms-pilot",
      LSM_ANDROID_KEY_PASSWORD:
        process.env.LSM_ANDROID_KEY_PASSWORD ||
        process.env.LSM_ANDROID_KEYSTORE_PASSWORD ||
        "",
    };
  }

  const secretDir = path.join(os.homedir(), ".lsm-comms");
  const keystorePath = path.join(secretDir, "android-pilot.keystore");
  const envFilePath = path.join(secretDir, "android-pilot-signing.env");
  const keyAlias = "lsm-comms-pilot";

  fs.mkdirSync(secretDir, { recursive: true, mode: 0o700 });

  if (fs.existsSync(keystorePath) && fs.existsSync(envFilePath)) {
    const parsed = parseEnvFile(envFilePath);
    return {
      LSM_ANDROID_KEYSTORE_PATH: parsed.LSM_ANDROID_KEYSTORE_PATH || keystorePath,
      LSM_ANDROID_KEYSTORE_PASSWORD: parsed.LSM_ANDROID_KEYSTORE_PASSWORD || "",
      LSM_ANDROID_KEY_ALIAS: parsed.LSM_ANDROID_KEY_ALIAS || keyAlias,
      LSM_ANDROID_KEY_PASSWORD:
        parsed.LSM_ANDROID_KEY_PASSWORD || parsed.LSM_ANDROID_KEYSTORE_PASSWORD || "",
    };
  }

  const password = randomBytes(18).toString("base64url");
  const keytoolBin = path.join(JAVA_HOME, "bin/keytool");
  const tool = fs.existsSync(keytoolBin) ? keytoolBin : "keytool";

  if (fs.existsSync(keystorePath)) {
    fs.rmSync(keystorePath, { force: true });
  }

  console.log(`Generating persistent pilot Android keystore at ${keystorePath}...`);
  execFileSync(
    tool,
    [
      "-genkeypair",
      "-v",
      "-storetype",
      "PKCS12",
      "-keystore",
      keystorePath,
      "-alias",
      keyAlias,
      "-keyalg",
      "RSA",
      "-keysize",
      "2048",
      "-validity",
      "10000",
      "-storepass",
      password,
      "-keypass",
      password,
      "-dname",
      "CN=LSM.Comms Pilot, O=LSM.Comms, C=RU",
    ],
    { stdio: "inherit" },
  );
  fs.chmodSync(keystorePath, 0o600);

  const envBody = [
    `LSM_ANDROID_KEYSTORE_PATH=${keystorePath}`,
    `LSM_ANDROID_KEYSTORE_PASSWORD=${password}`,
    `LSM_ANDROID_KEY_ALIAS=${keyAlias}`,
    `LSM_ANDROID_KEY_PASSWORD=${password}`,
    "",
  ].join("\n");
  fs.writeFileSync(envFilePath, envBody, { mode: 0o600 });
  fs.chmodSync(envFilePath, 0o600);

  return {
    LSM_ANDROID_KEYSTORE_PATH: keystorePath,
    LSM_ANDROID_KEYSTORE_PASSWORD: password,
    LSM_ANDROID_KEY_ALIAS: keyAlias,
    LSM_ANDROID_KEY_PASSWORD: password,
  };
}

const updaterKotlinPath = path.join(
  ANDROID_DIR,
  "app/src/main/java",
  ...pkgName.split("."),
  "LsmUpdaterModule.kt",
);
const forceClean = process.argv.includes("--clean") || !fs.existsSync(updaterKotlinPath);

if (!fs.existsSync(ANDROID_DIR) || forceClean) {
  console.log("Running expo prebuild --clean for Android (generating native updater plugin)...");
  execFileSync(
    "npx",
    ["expo", "prebuild", "--platform", "android", "--clean"],
    {
      cwd: MOBILE_ROOT,
      stdio: "inherit",
      env: { ...process.env, CI: "1", JAVA_HOME, ANDROID_HOME },
    },
  );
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

const signingEnv = ensureSigningEnv();
console.log(
  `Building signed Android Release APK (v${appVersion}, build ${appJson?.expo?.android?.versionCode || 1}) via Gradle...`,
);
execFileSync("./gradlew", ["assembleRelease"], {
  cwd: ANDROID_DIR,
  stdio: "inherit",
  env: {
    ...process.env,
    ...signingEnv,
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
console.log(`Signed Android APK copied -> ${OUT_APK}`);
