const fs = require("fs");
const path = require("path");
const { TelegramClient } = require("telegram");
const { StringSession } = require("telegram/sessions");
const input = require("input");

const ENV_PATH = path.join(__dirname, ".env");
require("dotenv").config({ path: ENV_PATH, quiet: true });

const DEFAULT_API_ID = Number(process.env.TELEGRAM_API_ID) || 0;
const DEFAULT_API_HASH = (process.env.TELEGRAM_API_HASH || "").trim();

function readEnvLines() {
    if (!fs.existsSync(ENV_PATH)) return [];
    return fs.readFileSync(ENV_PATH, "utf8")
        .split(/\r?\n/)
        .filter((line) => line.trim() !== "");
}

function saveEnvConfig(updates) {
    const entries = Object.entries(updates).filter(([, v]) => v !== undefined && v !== null);
    const lines = readEnvLines();
    const seen = new Set();

    const nextLines = lines.map((line) => {
        for (const [key, val] of entries) {
            const re = new RegExp(`^\\s*${key}\\s*=`);
            if (re.test(line)) {
                seen.add(key);
                process.env[key] = String(val);
                return `${key}=${val}`;
            }
        }
        return line;
    });

    for (const [key, val] of entries) {
        if (!seen.has(key)) {
            process.env[key] = String(val);
            nextLines.push(`${key}=${val}`);
        }
    }

    fs.writeFileSync(ENV_PATH, nextLines.join("\n") + "\n", "utf8");
}

function saveSessionToEnv(sessionStr) {
    saveEnvConfig({ TELEGRAM_SESSION: sessionStr });
}

function clearEnvSession() {
    delete process.env.TELEGRAM_SESSION;
    if (!fs.existsSync(ENV_PATH)) return;
    const nextLines = readEnvLines().filter((line) => !/^\s*TELEGRAM_SESSION\s*=/.test(line));
    fs.writeFileSync(ENV_PATH, nextLines.length ? nextLines.join("\n") + "\n" : "", "utf8");
}

async function loginAndSaveSession(apiId = DEFAULT_API_ID, apiHash = DEFAULT_API_HASH) {
    console.log("\n🔐 Starting new Telegram session login...");
    const resolvedId = Number(apiId) || Number(await input.text("Enter your Telegram API ID (from my.telegram.org): "));
    const resolvedHash = (apiHash || (await input.text("Enter your Telegram API Hash: "))).trim();

    const client = new TelegramClient(new StringSession(""), resolvedId, resolvedHash, {
        connectionRetries: 5,
    });

    await client.start({
        phoneNumber: async () => await input.text("Enter your Telegram mobile number (e.g. +919876543210): "),
        password: async () => await input.text("Enter your 2-Step Verification password (leave blank if none): "),
        phoneCode: async () => await input.text("Enter the OTP code sent to Telegram: "),
        onError: (err) => console.log("Login error:", err.message || err),
    });

    const savedSession = client.session.save();
    saveEnvConfig({
        TELEGRAM_API_ID: resolvedId,
        TELEGRAM_API_HASH: resolvedHash,
        TELEGRAM_SESSION: savedSession,
    });
    console.log("\n✅ Login successful! New session has been saved automatically to .env.");
    return { client, sessionString: savedSession };
}

if (require.main === module) {
    (async () => {
        try {
            const { client, sessionString } = await loginAndSaveSession();
            console.log("\nString Session (backup):\n" + sessionString + "\n");
            await client.disconnect();
            process.exit(0);
        } catch (err) {
            console.error("❌ Auth failed:", err.message || err);
            process.exit(1);
        }
    })();
}

module.exports = {
    DEFAULT_API_ID,
    DEFAULT_API_HASH,
    ENV_PATH,
    saveEnvConfig,
    saveSessionToEnv,
    clearEnvSession,
    loginAndSaveSession,
};
