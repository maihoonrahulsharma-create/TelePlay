const express = require("express");
const fs = require("fs");
const os = require("os");
const crypto = require("crypto");
const http = require("http");
const path = require("path");
const { exec } = require("child_process");
const { Api, TelegramClient, utils, errors } = require("telegram");
const { StringSession } = require("telegram/sessions");
const { computeCheck } = require("telegram/Password");
const cors = require("cors");
const bigInt = require("big-integer");
const {
    ENV_PATH,
    saveEnvConfig,
    clearEnvSession,
} = require("./auth");

require("dotenv").config({ path: ENV_PATH, quiet: true });

const app = express();
app.use(cors());
app.use(express.json({ limit: "25mb" }));

const PORT = 3000;
const LIBRARY_PATH = path.join(__dirname, "library.json");
const CURRENT_MACHINE_ID = crypto
    .createHash("sha256")
    .update(`${os.hostname()}|${os.platform()}|${os.arch()}`)
    .digest("hex")
    .slice(0, 16);

const SESSION_ERRORS = [
    "AUTH_KEY_DUPLICATED",
    "AUTH_KEY_UNREGISTERED",
    "AUTH_KEY_INVALID",
    "SESSION_REVOKED",
    "SESSION_EXPIRED",
    "USER_DEACTIVATED",
];

let client = null;
let telegramReady = false;
let telegramConnecting = false;
let telegramUser = null;
let telegramLastError = null;
let pendingAuth = null;

const MEDIA_CACHE_TTL_MS = 25 * 60 * 1000;
const MEDIA_CACHE_MAX = 250;
const mediaCache = new Map();

function getCachedMedia(key) {
    const entry = mediaCache.get(key);
    if (!entry) return null;
    if (Date.now() - entry.cachedAt > MEDIA_CACHE_TTL_MS) {
        mediaCache.delete(key);
        return null;
    }
    return entry;
}

function setCachedMedia(key, value) {
    if (mediaCache.size >= MEDIA_CACHE_MAX) {
        const oldestKey = mediaCache.keys().next().value;
        mediaCache.delete(oldestKey);
    }
    mediaCache.set(key, { ...value, cachedAt: Date.now() });
}

async function getMediaDetails(chatId, msgId, forceRefresh = false) {
    const cacheKey = `${chatId}_${msgId}`;
    if (!forceRefresh) {
        const cached = getCachedMedia(cacheKey);
        if (cached) return cached;
    }

    const messages = await client.getMessages(chatId, { ids: msgId });
    if (!messages || !messages.length || !messages[0] || !messages[0].media) {
        return null;
    }

    const message = messages[0];
    let fileSize = 0;
    let mimeType = "video/mp4";

    if (message.document) {
        fileSize = Number(message.document.size);
        if (message.document.mimeType) mimeType = message.document.mimeType;
    } else if (message.video) {
        fileSize = Number(message.video.size);
        if (message.video.mimeType) mimeType = message.video.mimeType;
    } else {
        return { unsupported: true };
    }

    if (mimeType === "application/x-matroska" || mimeType.includes("mkv")) {
        mimeType = "video/webm";
    } else if (!mimeType.startsWith("video/")) {
        mimeType = "video/mp4";
    }

    const details = { message, media: message.media, fileSize, mimeType };
    setCachedMedia(cacheKey, details);
    return details;
}

function waitForDrain(res) {
    return new Promise((resolve) => {
        if (res.closed || res.writableEnded) return resolve();
        const done = () => {
            res.removeListener("drain", done);
            res.removeListener("close", done);
            resolve();
        };
        res.once("drain", done);
        res.once("close", done);
    });
}

async function streamRangeParallel(res, req, media, start, end, sendHeaders) {
    const PART_SIZE = 512 * 1024; // 512KB (Telegram max upload.GetFile chunk)
    const CONCURRENCY = 3;        // 3 parallel chunks ahead for smooth playback
    const info = utils.getFileInfo(media);
    if (!info || !info.location || !info.dcId) {
        throw new Error("FALLBACK_ITER");
    }

    let dcId = info.dcId;
    const fileLocation = info.location;
    const alignedStart = Math.floor(start / PART_SIZE) * PART_SIZE;

    const offsets = [];
    for (let pos = alignedStart; pos <= end; pos += PART_SIZE) {
        offsets.push(pos);
    }

    let nextIndex = 0;
    let aborted = false;
    let headersSent = false;
    const onAbort = () => { aborted = true; };
    req.once("close", onAbort);
    res.once("close", onAbort);

    const fetchPart = async (blockOffset) => {
        let sender = await client.getSender(dcId);
        let retriedTimeout = false;
        for (;;) {
            if (aborted) return Buffer.alloc(0);
            try {
                const result = await client.invokeWithSender(
                    new Api.upload.GetFile({
                        location: fileLocation,
                        offset: bigInt(blockOffset),
                        limit: PART_SIZE,
                    }),
                    sender
                );
                if (result instanceof Api.upload.FileCdnRedirect) {
                    throw new Error("FALLBACK_ITER");
                }
                return result.bytes || Buffer.alloc(0);
            } catch (err) {
                if (err instanceof errors.FileMigrateError) {
                    dcId = err.newDc;
                    sender = await client.getSender(dcId);
                    continue;
                }
                if (err?.errorMessage === "TIMEOUT" && !retriedTimeout) {
                    retriedTimeout = true;
                    continue;
                }
                throw err;
            }
        }
    };

    const inFlight = new Map();
    const pump = () => {
        while (!aborted && inFlight.size < CONCURRENCY && nextIndex < offsets.length) {
            const idx = nextIndex++;
            const p = fetchPart(offsets[idx]);
            p.catch(() => {}); // handled when awaited in order
            inFlight.set(idx, p);
        }
    };

    try {
        pump();
        for (let idx = 0; idx < offsets.length; idx++) {
            if (aborted || res.writableEnded || res.closed || req.destroyed) break;
            const promise = inFlight.get(idx);
            const bytes = await promise;
            inFlight.delete(idx);
            pump();

            if (aborted || res.writableEnded || res.closed || req.destroyed) break;
            if (!headersSent) {
                sendHeaders();
                headersSent = true;
            }
            if (!bytes || bytes.length === 0) break;

            const blockOffset = offsets[idx];
            const sliceFrom = Math.max(0, start - blockOffset);
            const sliceEnd = Math.min(bytes.length, (end + 1) - blockOffset);
            if (sliceEnd > sliceFrom) {
                const slice = bytes.subarray(sliceFrom, sliceEnd);
                if (!res.write(slice)) {
                    await waitForDrain(res);
                }
            }
            if (bytes.length < PART_SIZE) break;
        }
        if (!headersSent && !aborted && !res.headersSent) {
            sendHeaders();
        }
    } finally {
        aborted = true;
        req.removeListener("close", onAbort);
        res.removeListener("close", onAbort);
    }
}

// ===================================================================
// 📚 SUBJECT-WISE VIDEO CLASSIFIER (Physics, Chemistry, Biology, etc.)
// ===================================================================
const SMALL_CAPS_MAP = {
    "ᴀ": "a", "ʙ": "b", "ᴄ": "c", "ᴅ": "d", "ᴇ": "e", "ꜰ": "f", "ɢ": "g", "ʜ": "h",
    "ɪ": "i", "ᴊ": "j", "ᴋ": "k", "ʟ": "l", "ᴍ": "m", "ɴ": "n", "ᴏ": "o", "ᴘ": "p",
    "ꞯ": "q", "ʀ": "r", "ꜱ": "s", "ᴛ": "t", "ᴜ": "u", "ᴠ": "v", "ᴡ": "w", "ʏ": "y", "ᴢ": "z",
};

function normalizeSearchText(str) {
    return String(str || "")
        .normalize("NFKD")
        .replace(/[\u0300-\u036f]/g, "")
        .replace(/[ᴀ-ᴢꜰꞯꜱ]/g, (ch) => SMALL_CAPS_MAP[ch] || ch)
        .toLowerCase();
}

const SUBJECT_RULES = [
    {
        name: "Physics",
        explicit: [/\bphysics\b/i, /\bphy\b/i, /\bbhautik/i, /भौतिक/],
        topics: [
            /\bunit\s*(?:&|and)?\s*(?:dimension|measurement)/i, /\bkinematics\b/i, /\bmechanics\b/i,
            /\bmotion\b/i, /\bnewton\b/i, /\blaws?\s+of\s+motion\b/i, /\bgravitation\b/i, /\bgravity\b/i,
            /\bwork[, ]+energy/i, /\bfriction\b/i, /\bmomentum\b/i, /\bcircular\s+motion\b/i,
            /\brotational\b/i, /\btorque\b/i, /\bpressure\b/i, /\barchimedes\b/i, /\bbuoyancy\b/i,
            /\bsurface\s+tension\b/i, /\bviscosity\b/i, /\belasticity\b/i, /\bshm\b/i, /\boscillation\b/i,
            /\bwave\b/i, /\bsound\b/i, /\bacoustics\b/i, /\boptics\b/i, /\breflection\b/i,
            /\brefraction\b/i, /\bmirror\b/i, /\blens\b/i, /\bprism\b/i, /\bhuman\s+eye\b/i,
            /\bdispersion\b/i, /\bthermodynamics\b/i, /\bheat\b/i, /\bcalorimetry\b/i,
            /\belectricity\b/i, /\belectric\s+current\b/i, /\belectrostatic/i, /\bohm'?s?\s+law\b/i,
            /\bresistance\b/i, /\bcapacitance\b/i, /\bmagnetism\b/i, /\bmagnetic\b/i,
            /\belectromagnetic\b/i, /\bmodern\s+physics\b/i, /\bsemiconductor\b/i, /\bscalar\b/i,
            /\bvector\b/i, /\bprojectile\b/i, /\btransformer\b/i, /\balternating\s+current\b/i,
        ],
    },
    {
        name: "Chemistry",
        explicit: [/\bchemistry\b/i, /\bchem\b/i, /\brasayan/i, /रसायन/],
        topics: [
            /\bmatter\b/i, /\batomic\s+structure\b/i, /\bstructure\s+of\s+atom\b/i, /\batom\b/i,
            /\bmolecule\b/i, /\bmole\s+concept\b/i, /\bperiodic\s+table\b/i, /\bperiodic\s+classification\b/i,
            /\bchemical\s+reaction/i, /\bchemical\s+equation/i, /\bchemical\s+bonding\b/i,
            /\bacid[s,]?\s*(?:,|&|and)?\s*base/i, /\bsalt[s]?\b/i, /\bph\s+scale\b/i,
            /\bmetal[s]?\s*(?:&|and)?\s*non[- ]?metal/i, /\bmetallurgy\b/i, /\balloy[s]?\b/i,
            /\bcarbon\b/i, /\bhydrocarbon\b/i, /\borganic\s+chem/i, /\binorganic\b/i,
            /\bisotope/i, /\bvalency\b/i, /\boxidation\b/i, /\breduction\b/i, /\bredox\b/i,
            /\bcolloid/i, /\bpolymer/i, /\bfuel[s]?\b/i, /\bcatalyst\b/i, /\bradioactivity\b/i,
            /\bgas\s+law/i, /\belectrochemistry\b/i, /\bsolution\b/i, /\biupac\b/i,
            /\bhalogen/i, /\bnoble\s+gas/i, /\bfertilizer/i, /\bexplosive/i, /\bglass\b/i, /\bcement\b/i,
        ],
    },
    {
        name: "Biology",
        explicit: [/\bbiology\b/i, /\bbio\b/i, /\bbotany\b/i, /\bzoology\b/i, /\bjeev\s*vigyan/i, /जीव\s*विज्ञान/, /वनस्पति/, /जंतु/],
        topics: [
            /\bcell\b/i, /\bcytology\b/i, /\btissue\b/i, /\bnutrition\b/i, /\bdigestive\b/i,
            /\bdigestion\b/i, /\bblood\b/i, /\bcirculatory\b/i, /\bheart\b/i, /\bskeletal\b/i,
            /\bbone[s]?\b/i, /\bexcretory\b/i, /\bkidney\b/i, /\bnervous\s+system\b/i, /\bbrain\b/i,
            /\bendocrine\b/i, /\bhormone/i, /\bgland[s]?\b/i, /\brespiratory\b/i, /\brespiration\b/i,
            /\blungs\b/i, /\breproduction\b/i, /\bgenetics\b/i, /\bheredity\b/i, /\bdna\b/i, /\brna\b/i,
            /\bchromosome/i, /\bevolution\b/i, /\btaxonomy\b/i, /\bplant\s+kingdom\b/i,
            /\banimal\s+kingdom\b/i, /\bclassification\s+of\s+organism/i, /\bphotosynthesis\b/i,
            /\btranspiration\b/i, /\bmicroorganism/i, /\bbacteria\b/i, /\bvirus\b/i, /\bfungi\b/i,
            /\bdisease[s]?\b/i, /\bvitamin[s]?\b/i, /\benzyme[s]?\b/i, /\bprotein[s]?\b/i,
            /\bcarbohydrate/i, /\becology\b/i, /\benvironment\b/i, /\bbiodiversity\b/i,
            /\bsensory\s+organ/i, /\bmuscle[s]?\b/i, /\bmitosis\b/i, /\bmeiosis\b/i, /\bprotozoa\b/i,
        ],
    },
    {
        name: "Mathematics",
        explicit: [/\bmath(?:ematics|s)?\b/i, /\bganit\b/i, /गणित/],
        topics: [
            /\balgebra\b/i, /\btrigonometry\b/i, /\bgeometry\b/i, /\bmensuration\b/i,
            /\bpercentage\b/i, /\bprofit\s*(?:&|and)?\s*loss\b/i, /\bratio\b/i, /\baverage\b/i,
            /\bnumber\s+system\b/i, /\blcm\b/i, /\bhcf\b/i, /\bcompound\s+interest\b/i,
            /\bsimple\s+interest\b/i, /\bprobability\b/i, /\bpermutation\b/i, /\bquadratic\b/i,
            /\btime\s*(?:&|and)?\s*work\b/i, /\bpipe\s*(?:&|and)?\s*cistern/i,
        ],
    },
    {
        name: "Reasoning",
        explicit: [/\breasoning\b/i, /तर्कशक्ति/],
        topics: [/\bsyllogism\b/i, /\bblood\s+relation\b/i, /\bcoding[- ]?decoding\b/i, /\bseating\s+arrangement\b/i, /\banalogy\b/i, /\bvenn\s+diagram\b/i],
    },
    {
        name: "History",
        explicit: [/\bhistory\b/i, /\bitihas\b/i, /इतिहास/],
        topics: [/\bancient\b/i, /\bmedieval\b/i, /\bmodern\s+history\b/i, /\bmughal\b/i, /\bharappa\b/i, /\bindus\s+valley\b/i, /\bvedic\b/i, /\bmaurya\b/i, /\b1857\b/, /\bgandhi\b/i, /\bdelhi\s+sultanate\b/i],
    },
    {
        name: "Polity",
        explicit: [/\bpolity\b/i, /\bpolitical\s+science\b/i, /राजनीति/, /संविधान/],
        topics: [/\bconstitution\b/i, /\bsamvidhan\b/i, /\bparliament\b/i, /\bfundamental\s+right/i, /\bpanchayati\b/i, /\bsupreme\s+court\b/i],
    },
    {
        name: "Geography",
        explicit: [/\bgeography\b/i, /\bbhugol\b/i, /भूगोल/],
        topics: [/\bsolar\s+system\b/i, /\bmonsoon\b/i, /\batmosphere\b/i, /\bindian\s+geography\b/i, /\bworld\s+geography\b/i, /\briver\s+system\b/i],
    },
    {
        name: "Economics",
        explicit: [/\beconomics\b/i, /\beconomy\b/i, /\barthshastra\b/i, /अर्थशास्त्र/],
        topics: [/\bgdp\b/i, /\binflation\b/i, /\bfiscal\s+policy\b/i, /\bmonetary\s+policy\b/i, /\bfive\s+year\s+plan\b/i],
    },
    {
        name: "Computer",
        explicit: [/\bcomputer\b/i, /कंप्यूटर/],
        topics: [/\boperating\s+system\b/i, /\bdbms\b/i, /\bms\s+(?:word|excel|office)\b/i],
    },
    {
        name: "Hindi",
        explicit: [/\bhindi\b/i, /हिंदी/],
        topics: [/\bsandhi\b/i, /\bsamas\b/i, /\balankar\b/i, /\bvyakaran\b/i],
    },
    {
        name: "English",
        explicit: [/\benglish\b/i, /\bgrammar\b/i],
        topics: [/\bsynonyms?\b/i, /\bantonyms?\b/i, /\bnarration\b/i, /\bpreposition\b/i],
    },
    {
        name: "Current Affairs & GK",
        explicit: [/\bcurrent\s+affairs?\b/i, /\bstatic\s+gk\b/i, /\bgeneral\s+(?:knowledge|awareness)\b/i, /\bgk\b/i, /\bbihar\s+special\b/i],
        topics: [],
    },
    {
        name: "Science",
        explicit: [/\bscience\b/i, /\bvigyan\b/i, /विज्ञान/],
        topics: [],
    },
    {
        name: "Test & Revision",
        explicit: [/\blive\s+test\b/i, /\bmock\s+test\b/i, /\bpractice\s+set\b/i, /\bmarathon\b/i, /\brevision\b/i, /\bpyq\b/i],
        topics: [],
    },
];

function detectSubjectFromText(text, includeTopics = true) {
    const clean = normalizeSearchText(text);
    if (!clean) return null;
    for (const rule of SUBJECT_RULES) {
        if (rule.explicit.some((re) => re.test(clean))) return rule.name;
    }
    if (includeTopics) {
        for (const rule of SUBJECT_RULES) {
            if (rule.topics.some((re) => re.test(clean))) return rule.name;
        }
    }
    return null;
}

function getDocumentFileName(message) {
    const attrs = message?.document?.attributes;
    if (!Array.isArray(attrs)) return "";
    for (const attr of attrs) {
        if (attr && (attr.className === "DocumentAttributeFilename" || "fileName" in attr) && attr.fileName) {
            return String(attr.fileName);
        }
    }
    return "";
}

function parseIndexMessageSubjects(msg) {
    if (!msg || !msg.message || !Array.isArray(msg.entities)) return [];
    const subjects = [];
    for (const entity of msg.entities) {
        if (entity.className === "MessageEntityTextUrl" && entity.url) {
            const m = String(entity.url).match(/t\.me\/(?:c\/)?[a-zA-Z0-9_]+\/(?:\d+\/)?(\d+)/);
            if (!m) continue;
            let name = msg.message.substring(entity.offset, entity.offset + entity.length).trim();
            name = name.replace(/^[0-9]+[.)\-:\s]+/, "").replace(/[→|]+/g, " ").trim();
            const targetMsgId = parseInt(m[1], 10);
            if (name && !isNaN(targetMsgId)) {
                subjects.push({ name, msgId: targetMsgId });
            }
        }
    }
    subjects.sort((a, b) => a.msgId - b.msgId);
    return subjects;
}

async function resolveSubjectBoundaries(chatId, indexId) {
    try {
        if (indexId && !isNaN(indexId)) {
            const msgs = await client.getMessages(chatId, { ids: indexId });
            const parsed = parseIndexMessageSubjects(msgs && msgs[0]);
            if (parsed.length > 0) return parsed;
        }

        const pinned = await client.getMessages(chatId, {
            filter: new Api.InputMessagesFilterPinned(),
            limit: 5,
        });
        for (const msg of pinned) {
            const parsed = parseIndexMessageSubjects(msg);
            if (parsed.length >= 2) return parsed;
        }
    } catch (_) {
        // Ignore if pinned/index lookup fails; fallback to keyword + header classification
    }
    return [];
}

function isSessionError(err) {
    const msg = String(err?.errorMessage || err?.message || err || "");
    return SESSION_ERRORS.some((code) => msg.includes(code));
}

function normalizeChatId(rawChatId) {
    const value = String(rawChatId || "").trim();
    return /^\d+$/.test(value) ? "-100" + value : value;
}

function openPlayerPage() {
    const appUrl = `http://localhost:${PORT}`;
    exec(`start "" "${appUrl}"`, (err) => {
        if (err) exec(`termux-open "${appUrl}"`, () => {});
    });
}

async function destroyClientSafely(tgClient) {
    if (!tgClient) return;
    try {
        await tgClient.destroy();
    } catch (_) {
        try {
            await tgClient.disconnect();
        } catch (_) {}
    }
}

async function fetchUserSummary(tgClient) {
    try {
        const me = await tgClient.getMe();
        if (!me) return null;
        return {
            id: me.id ? String(me.id) : "",
            firstName: [me.firstName, me.lastName].filter(Boolean).join(" ").trim() || "Telegram User",
            username: me.username || "",
            phone: me.phone || "",
        };
    } catch (_) {
        return null;
    }
}

async function activateTelegramClient(tgClient, apiId, apiHash, sessionString) {
    const prev = client;
    client = tgClient;
    telegramReady = true;
    telegramLastError = null;
    mediaCache.clear();
    telegramUser = await fetchUserSummary(tgClient);
    saveEnvConfig({
        TELEGRAM_API_ID: Number(apiId),
        TELEGRAM_API_HASH: String(apiHash).trim(),
        TELEGRAM_SESSION: String(sessionString).trim(),
        TELEGRAM_MACHINE_ID: CURRENT_MACHINE_ID,
    });
    if (prev && prev !== tgClient) {
        await destroyClientSafely(prev);
    }
}

async function initTelegramClient() {
    const savedApiId = Number(process.env.TELEGRAM_API_ID) || 0;
    const savedApiHash = (process.env.TELEGRAM_API_HASH || "").trim();
    const savedSession = (process.env.TELEGRAM_SESSION || "").trim();
    const savedMachineId = (process.env.TELEGRAM_MACHINE_ID || "").trim();

    if (savedSession && savedMachineId && savedMachineId !== CURRENT_MACHINE_ID) {
        telegramReady = false;
        telegramUser = null;
        telegramLastError = null;
        clearEnvSession();
        console.log("ℹ️ New computer detected! Previous computer's session was cleared so you can sign in fresh.");
        return;
    }

    if (!savedApiId || !savedApiHash || !savedSession) {
        telegramReady = false;
        telegramUser = null;
        telegramLastError = null;
        console.log("ℹ️ Telegram credentials are not configured yet. Open Telegram Setup in the browser app to connect.");
        return;
    }

    telegramConnecting = true;
    const candidate = new TelegramClient(new StringSession(savedSession), savedApiId, savedApiHash, {
        connectionRetries: 5,
    });
    try {
        await candidate.connect();
        const authorized = await candidate.isUserAuthorized();
        if (authorized) {
            client = candidate;
            telegramReady = true;
            telegramLastError = null;
            telegramUser = await fetchUserSummary(candidate);
            if (!savedMachineId) {
                saveEnvConfig({ TELEGRAM_MACHINE_ID: CURRENT_MACHINE_ID });
            }
            console.log("✅ Telegram Server Ready! Streaming Engine & Extractor ON.");
            return;
        }
        telegramLastError = "Previous Telegram session has been logged out. Please reconnect in Telegram Setup.";
        await destroyClientSafely(candidate);
    } catch (err) {
        await destroyClientSafely(candidate);
        telegramReady = false;
        telegramUser = null;
        const msg = err?.errorMessage || err?.message || "Connection failed";
        telegramLastError = isSessionError(err)
            ? `Session expired or duplicated (${msg}). Please enter a new session or sign in with OTP in Telegram Setup.`
            : msg;
        console.log("⚠️ Could not connect to Telegram:", telegramLastError);
    } finally {
        telegramConnecting = false;
    }
}

// ===================================================================
// 🌐 WEB UI + TELEGRAM SETUP & LOCAL LIBRARY APIs (NO CLI NEEDED!)
// ===================================================================
app.get("/", (req, res) => {
    res.sendFile(path.join(__dirname, "teleplay.html"));
});

app.get("/api/telegram/status", (req, res) => {
    const apiId = Number(process.env.TELEGRAM_API_ID) || "";
    const apiHash = (process.env.TELEGRAM_API_HASH || "").trim();
    const hasSession = Boolean((process.env.TELEGRAM_SESSION || "").trim());
    res.json({
        ready: telegramReady,
        connecting: telegramConnecting,
        needsSetup: !telegramReady,
        hasCredentials: Boolean(apiId && apiHash && hasSession),
        apiId: apiId || "",
        hasApiHash: Boolean(apiHash),
        user: telegramUser,
        lastError: telegramLastError,
    });
});

function resolveAppCredentials(body) {
    const apiId = Number(body?.apiId);
    const apiHash = String(body?.apiHash || "").trim();
    return { apiId, apiHash };
}

app.post("/api/telegram/connect", async (req, res) => {
    const { apiId, apiHash } = resolveAppCredentials(req.body);
    const sessionString = String(req.body?.sessionString || "").trim();

    if (!apiId || isNaN(apiId) || !apiHash || !sessionString) {
        return res.status(400).json({ success: false, error: "API ID, API Hash, and Session String are all required." });
    }

    if (pendingAuth?.client) {
        await destroyClientSafely(pendingAuth.client);
        pendingAuth = null;
    }

    telegramConnecting = true;
    const candidate = new TelegramClient(new StringSession(sessionString), apiId, apiHash, {
        connectionRetries: 5,
    });

    try {
        await candidate.connect();
        const authorized = await candidate.isUserAuthorized();
        if (!authorized) {
            await destroyClientSafely(candidate);
            return res.status(401).json({
                success: false,
                error: "This Session String is not authorized or valid. Please create a new session using OTP login.",
            });
        }
        await activateTelegramClient(candidate, apiId, apiHash, sessionString);
        console.log("✅ Telegram connected via Web UI!");
        res.json({ success: true, user: telegramUser });
    } catch (err) {
        await destroyClientSafely(candidate);
        const msg = err?.errorMessage || err?.message || "Connect failed";
        telegramLastError = msg;
        res.status(400).json({
            success: false,
            error: isSessionError(err)
                ? `This Session String has expired or been duplicated (${msg}). Please create a new session with OTP login.`
                : `Connection failed: ${msg}`,
        });
    } finally {
        telegramConnecting = false;
    }
});

app.post("/api/telegram/send-code", async (req, res) => {
    const { apiId, apiHash } = resolveAppCredentials(req.body);
    const phoneNumber = String(req.body?.phoneNumber || "").trim();

    if (!apiId || isNaN(apiId) || !apiHash || !phoneNumber) {
        return res.status(400).json({ success: false, error: "Please enter a valid Phone Number (e.g. +91...) and API keys." });
    }

    if (pendingAuth?.client) {
        await destroyClientSafely(pendingAuth.client);
        pendingAuth = null;
    }

    const authClient = new TelegramClient(new StringSession(""), apiId, apiHash, {
        connectionRetries: 5,
    });

    try {
        await authClient.connect();
        const sendResult = await authClient.sendCode({ apiId, apiHash }, phoneNumber);
        pendingAuth = {
            client: authClient,
            apiId,
            apiHash,
            phoneNumber,
            phoneCodeHash: sendResult.phoneCodeHash,
            awaitingPassword: false,
        };
        res.json({
            success: true,
            isCodeViaApp: Boolean(sendResult.isCodeViaApp),
        });
    } catch (err) {
        await destroyClientSafely(authClient);
        pendingAuth = null;
        res.status(400).json({
            success: false,
            error: `Failed to send OTP: ${err?.errorMessage || err?.message || err}`,
        });
    }
});

app.post("/api/telegram/verify-code", async (req, res) => {
    if (!pendingAuth || !pendingAuth.client) {
        return res.status(400).json({ success: false, error: "Please click 'Send OTP' first." });
    }

    const phoneCode = String(req.body?.phoneCode || "").trim();
    const password = String(req.body?.password || "");
    const { client: authClient, apiId, apiHash, phoneNumber, phoneCodeHash } = pendingAuth;

    try {
        if (!pendingAuth.awaitingPassword) {
            if (!phoneCode) {
                return res.status(400).json({ success: false, error: "Please enter the OTP code." });
            }
            try {
                const signInRes = await authClient.invoke(
                    new Api.auth.SignIn({
                        phoneNumber,
                        phoneCodeHash,
                        phoneCode,
                    })
                );
                if (signInRes instanceof Api.auth.AuthorizationSignUpRequired) {
                    return res.status(400).json({
                        success: false,
                        error: "No Telegram account exists for this number. Please sign up in the Telegram app first.",
                    });
                }
            } catch (err) {
                if (err?.errorMessage === "SESSION_PASSWORD_NEEDED") {
                    pendingAuth.awaitingPassword = true;
                    if (!password) {
                        return res.json({
                            success: false,
                            needsPassword: true,
                            message: "2-Step Verification is enabled. Please enter your 2FA password.",
                        });
                    }
                } else {
                    throw err;
                }
            }
        }

        if (pendingAuth.awaitingPassword) {
            if (!password) {
                return res.status(400).json({
                    success: false,
                    needsPassword: true,
                    error: "Please enter your 2FA password.",
                });
            }
            const passwordSrpResult = await authClient.invoke(new Api.account.GetPassword());
            const passwordSrpCheck = await computeCheck(passwordSrpResult, password);
            await authClient.invoke(new Api.auth.CheckPassword({ password: passwordSrpCheck }));
        }

        const sessionString = authClient.session.save();
        pendingAuth = null;
        await activateTelegramClient(authClient, apiId, apiHash, sessionString);
        console.log("✅ Browser OTP login successful! Session saved to .env.");
        res.json({ success: true, sessionString, user: telegramUser });
    } catch (err) {
        const msg = err?.errorMessage || err?.message || "Verification failed";
        if (/PHONE_CODE_EXPIRED|AUTH_RESTART/i.test(msg)) {
            await destroyClientSafely(authClient);
            pendingAuth = null;
        }
        res.status(400).json({
            success: false,
            needsPassword: Boolean(pendingAuth?.awaitingPassword),
            error: `Verification failed: ${msg}`,
        });
    }
});

app.post("/api/telegram/logout", async (req, res) => {
    const oldClient = client;
    client = null;
    telegramReady = false;
    telegramUser = null;
    telegramLastError = null;
    mediaCache.clear();
    clearEnvSession();
    if (pendingAuth?.client) {
        await destroyClientSafely(pendingAuth.client);
        pendingAuth = null;
    }
    if (oldClient) {
        await destroyClientSafely(oldClient);
    }
    res.json({ success: true });
});

app.get("/api/library", (req, res) => {
    try {
        if (!fs.existsSync(LIBRARY_PATH)) return res.json({ groups: {} });
        const raw = fs.readFileSync(LIBRARY_PATH, "utf8");
        const parsed = JSON.parse(raw);
        if (parsed && parsed.machineId && parsed.machineId !== CURRENT_MACHINE_ID) {
            return res.json({ groups: {} });
        }
        res.json({ groups: parsed && typeof parsed.groups === "object" ? parsed.groups : {} });
    } catch (_) {
        res.json({ groups: {} });
    }
});

app.post("/api/library", (req, res) => {
    try {
        const groups = req.body && typeof req.body.groups === "object" ? req.body.groups : {};
        fs.writeFileSync(LIBRARY_PATH, JSON.stringify({ machineId: CURRENT_MACHINE_ID, groups }, null, 2), "utf8");
        res.json({ success: true });
    } catch (err) {
        res.status(500).json({ success: false, error: err.message });
    }
});

app.post("/api/app/reset", async (req, res) => {
    const oldClient = client;
    client = null;
    telegramReady = false;
    telegramUser = null;
    telegramLastError = null;
    mediaCache.clear();
    clearEnvSession();
    delete process.env.TELEGRAM_API_ID;
    delete process.env.TELEGRAM_API_HASH;
    delete process.env.TELEGRAM_MACHINE_ID;
    try {
        if (fs.existsSync(ENV_PATH)) fs.unlinkSync(ENV_PATH);
    } catch (_) {}
    try {
        if (fs.existsSync(LIBRARY_PATH)) fs.unlinkSync(LIBRARY_PATH);
    } catch (_) {}
    if (pendingAuth?.client) {
        await destroyClientSafely(pendingAuth.client);
        pendingAuth = null;
    }
    if (oldClient) {
        await destroyClientSafely(oldClient);
    }
    res.json({ success: true });
});

// 🎬 ENDPOINT 1: Video Streaming (Cached Metadata + 4MB Aligned + 3x Parallel 512KB Chunks)
app.get("/stream/:chatId/:msgId", async (req, res) => {
    if (!telegramReady || !client) {
        return res.status(503).send("Telegram is not connected yet. Complete Telegram Setup in the app and try again.");
    }

    try {
        const chatId = normalizeChatId(req.params.chatId);
        const msgId = parseInt(req.params.msgId, 10);

        let details = await getMediaDetails(chatId, msgId);
        if (!details) {
            return res.status(404).send("Video not found");
        }
        if (details.unsupported) {
            return res.status(400).send("Unsupported media type");
        }

        const { fileSize, mimeType } = details;
        const range = req.headers.range;

        if (range) {
            const parts = range.replace(/bytes=/, "").split("-");
            const start = parseInt(parts[0], 10);

            const CHUNK_SIZE = 4 * 1024 * 1024; // 4MB aligned chunks (8 x 512KB)
            const requestedEnd = parts[1] ? parseInt(parts[1], 10) : start + CHUNK_SIZE - 1;
            const end = Math.min(requestedEnd, fileSize - 1);

            if (isNaN(start) || isNaN(end) || start < 0 || start >= fileSize || end < start) {
                res.writeHead(416, { "Content-Range": `bytes */${fileSize}` });
                return res.end();
            }

            const chunksize = (end - start) + 1;
            const sendRangeHeaders = () => {
                if (!res.headersSent) {
                    res.writeHead(206, {
                        "Content-Range": `bytes ${start}-${end}/${fileSize}`,
                        "Accept-Ranges": "bytes",
                        "Content-Length": chunksize,
                        "Content-Type": mimeType,
                    });
                }
            };

            try {
                await streamRangeParallel(res, req, details.media, start, end, sendRangeHeaders);
                if (!res.writableEnded) res.end();
                return;
            } catch (err) {
                const msg = String(err?.errorMessage || err?.message || "");
                if (!res.headersSent && /FILE_REFERENCE_EXPIRED|FILEREF_UPGRADE_NEEDED/i.test(msg)) {
                    details = await getMediaDetails(chatId, msgId, true);
                    if (details && details.media) {
                        await streamRangeParallel(res, req, details.media, start, end, sendRangeHeaders);
                        if (!res.writableEnded) res.end();
                        return;
                    }
                }
                if (res.headersSent) {
                    if (/FILE_REFERENCE_EXPIRED|FILEREF_UPGRADE_NEEDED/i.test(msg)) {
                        mediaCache.delete(`${chatId}_${msgId}`);
                    }
                    if (!res.writableEnded) res.end();
                    return;
                }
                // Fallback to gramJS iterDownload if needed (e.g. CDN redirect)
            }

            sendRangeHeaders();
            const stream = client.iterDownload({
                file: details.media,
                offset: bigInt(start),
            });

            let remaining = chunksize;
            for await (const chunk of stream) {
                if (res.writableEnded || res.closed || req.destroyed || remaining <= 0) break;
                const slice = chunk.length > remaining ? chunk.subarray(0, remaining) : chunk;
                if (!res.write(slice)) await waitForDrain(res);
                remaining -= slice.length;
                if (remaining <= 0) break;
            }
            if (typeof stream.close === "function") await stream.close().catch(() => {});
            if (!res.writableEnded) res.end();
        } else {
            const sendFullHeaders = () => {
                if (!res.headersSent) {
                    res.writeHead(200, {
                        "Content-Length": fileSize,
                        "Accept-Ranges": "bytes",
                        "Content-Type": mimeType,
                    });
                }
            };

            try {
                await streamRangeParallel(res, req, details.media, 0, fileSize - 1, sendFullHeaders);
                if (!res.writableEnded) res.end();
                return;
            } catch (err) {
                if (res.headersSent) {
                    if (!res.writableEnded) res.end();
                    return;
                }
            }

            sendFullHeaders();
            const stream = client.iterDownload({
                file: details.media,
            });

            for await (const chunk of stream) {
                if (res.writableEnded || res.closed || req.destroyed) break;
                if (!res.write(chunk)) await waitForDrain(res);
            }
            if (typeof stream.close === "function") await stream.close().catch(() => {});
            if (!res.writableEnded) res.end();
        }
    } catch (error) {
        console.error("Streaming error:", error.message);
        if (!res.headersSent) res.status(500).send("Server Error");
    }
});

// 🖼️ ENDPOINT 2: Video Thumbnail Extraction
app.get("/thumb/:chatId/:msgId", async (req, res) => {
    if (!telegramReady || !client) {
        return res.status(503).send("Telegram server is not ready");
    }

    try {
        const chatId = normalizeChatId(req.params.chatId);
        const msgId = parseInt(req.params.msgId, 10);

        const messages = await client.getMessages(chatId, { ids: msgId });
        if (!messages || !messages.length || !messages[0].media) {
            return res.status(404).send("Media not found");
        }

        const buffer = await client.downloadMedia(messages[0], { thumb: 1 });

        if (buffer) {
            res.writeHead(200, {
                "Content-Type": "image/jpeg",
                "Cache-Control": "public, max-age=86400",
            });
            res.end(buffer);
        } else {
            res.status(404).send("No thumbnail found");
        }
    } catch (error) {
        console.error("Thumbnail error:", error.message);
        res.status(500).send("Error fetching thumbnail");
    }
});

// 🛠️ ENDPOINT 3: GUI Extractor (Fast messages.GetHistory + Auto Subject-Wise Folder Division)
app.get("/extract-videos", async (req, res) => {
    if (!telegramReady || !client) {
        return res.status(503).json({ success: false, error: "Telegram is not connected yet. Please connect your account in Telegram Setup." });
    }

    req.setTimeout(0);
    res.setTimeout(0);

    try {
        const rawChatId = String(req.query.chatId || "").trim();
        const chatId = normalizeChatId(rawChatId);
        const startId = parseInt(req.query.start, 10);
        const endId = parseInt(req.query.end, 10);
        const indexId = req.query.indexId ? parseInt(req.query.indexId, 10) : null;
        const groupBySubject = req.query.groupBySubject !== "0";

        if (!rawChatId || isNaN(startId) || isNaN(endId)) {
            return res.status(400).json({ success: false, error: "Valid chatId, start, and end message IDs are required." });
        }

        const minId = Math.min(startId, endId);
        const maxId = Math.max(startId, endId);
        const linkPrefix = /^\d+$/.test(rawChatId) ? `https://t.me/c/${rawChatId}` : `https://t.me/${rawChatId}`;

        console.log(`📥 Extracting ${rawChatId}: ID ${minId} to ${maxId} (Subject folders: ${groupBySubject ? "ON" : "OFF"})...`);

        const indexBoundaries = groupBySubject ? await resolveSubjectBoundaries(chatId, indexId) : [];

        const events = [];
        const topicIds = new Set();

        for await (const message of client.iterMessages(chatId, {
            minId: Math.max(0, minId - 1),
            offsetId: maxId + 1,
            waitTime: 0.25,
        })) {
            if (req.destroyed || res.closed) {
                console.log("⚠️ Browser cancelled the extraction request.");
                return;
            }
            if (!message || message.id < minId || message.id > maxId) continue;

            if (message.media && (message.document || message.video)) {
                const fullText = String(message.message || "");
                const firstLine = fullText.split(/\r?\n/).find((l) => l.trim() !== "") || "";
                const fileName = getDocumentFileName(message);
                const topicId = message.replyTo && message.replyTo.forumTopic
                    ? (message.replyTo.replyToTopId || message.replyTo.replyToMsgId || null)
                    : null;
                if (topicId) topicIds.add(topicId);

                events.push({
                    kind: "video",
                    id: message.id,
                    rawTitle: firstLine.trim(),
                    fullText,
                    fileName,
                    topicId,
                });
            } else if (groupBySubject && !message.media && message.message) {
                const trimmed = message.message.trim();
                const embeddedIndex = parseIndexMessageSubjects(message);
                if (embeddedIndex.length >= 2 && indexBoundaries.length === 0) {
                    indexBoundaries.push(...embeddedIndex);
                } else if (trimmed.length > 0 && trimmed.length <= 120) {
                    const headerSubject = detectSubjectFromText(trimmed, false);
                    if (headerSubject) {
                        events.push({ kind: "header", id: message.id, subject: headerSubject });
                    }
                }
            }
        }

        // Fetch Forum Topic titles if this is a Telegram Forum group
        const topicMap = new Map();
        if (groupBySubject && topicIds.size > 0) {
            try {
                const inputPeer = await client.getInputEntity(chatId);
                const topicRes = await client.invoke(
                    new Api.channels.GetForumTopicsByID({
                        channel: inputPeer,
                        topics: Array.from(topicIds),
                    })
                );
                if (topicRes && Array.isArray(topicRes.topics)) {
                    for (const t of topicRes.topics) {
                        if (t && t.id && t.title) topicMap.set(t.id, t.title.trim());
                    }
                }
            } catch (_) {
                // Non-forum channel or missing permission — ignore gracefully
            }
        }

        indexBoundaries.sort((a, b) => a.msgId - b.msgId);
        events.reverse(); // Ascending order (old to new)

        let fileContent = "";
        let videoCount = 0;
        let activeSubject = null;
        const breakdown = {};

        for (const ev of events) {
            if (ev.kind === "header") {
                activeSubject = ev.subject;
                continue;
            }

            videoCount++;
            const cleanBaseName = ev.fileName.replace(/\.(mp4|mkv|webm|avi|mov)$/i, "").trim();
            let title = ev.rawTitle || cleanBaseName || `Video_Part_${videoCount}`;
            if (title.endsWith("-")) title = title.slice(0, -1).trim();

            if (!groupBySubject) {
                fileContent += `${title.replace(/→/g, "-")} - ${linkPrefix}/${ev.id}\n`;
                continue;
            }

            // If title already has explicit "Folder → Title", keep it as-is
            if (title.includes("→")) {
                const topFolder = title.split("→")[0].trim() || "General";
                breakdown[topFolder] = (breakdown[topFolder] || 0) + 1;
                fileContent += `${title} - ${linkPrefix}/${ev.id}\n`;
                continue;
            }

            let subject = null;

            // 1. Index message boundaries (exact author mapping)
            if (indexBoundaries.length > 0) {
                for (let k = indexBoundaries.length - 1; k >= 0; k--) {
                    if (ev.id >= indexBoundaries[k].msgId) {
                        subject = indexBoundaries[k].name;
                        break;
                    }
                }
                if (!subject) subject = "Intro & Others";
            }

            // 2. Telegram Forum Topic title
            if (!subject && ev.topicId && topicMap.has(ev.topicId)) {
                subject = topicMap.get(ev.topicId);
            }

            // 3. Caption + Filename + Chapter/Topic keyword classifier
            if (!subject) {
                const detected = detectSubjectFromText(`${ev.rawTitle}\n${ev.fileName}\n${ev.fullText}`, true);
                if (detected) {
                    subject = detected;
                    activeSubject = detected;
                } else if (activeSubject) {
                    subject = activeSubject;
                } else {
                    subject = "General";
                }
            }

            const safeTitle = title.replace(/→/g, "-").trim() || `Video_Part_${videoCount}`;
            breakdown[subject] = (breakdown[subject] || 0) + 1;
            fileContent += `${subject} → ${safeTitle} - ${linkPrefix}/${ev.id}\n`;
        }

        console.log(`✅ Extraction complete: ${videoCount} videos found.`, breakdown);
        res.send({ success: true, count: videoCount, breakdown, data: fileContent });
    } catch (error) {
        console.error("Extraction error:", error.message);
        const waitSec = error.seconds ? ` (try again in ${error.seconds}s)` : "";
        if (!res.headersSent) {
            res.status(500).send({
                success: false,
                error: error.errorMessage === "FLOOD" || /FLOOD_WAIT/i.test(error.message || "")
                    ? `Telegram Flood Wait limit reached${waitSec}. Please try again shortly.`
                    : `Extraction failed: ${error.message}`,
            });
        }
    }
});

// 🚀 SERVER STARTUP
const server = http.createServer(app);

server.on("error", (err) => {
    if (err.code === "EADDRINUSE") {
        console.log(`\n⚠️ Server is already running on port ${PORT}!`);
        console.log("👉 Keep the existing start.bat window open instead of starting a second one.");
        openPlayerPage();
        process.exit(0);
    }
    console.error("❌ Server error:", err.message);
    process.exit(1);
});

process.on("unhandledRejection", (reason) => {
    if (isSessionError(reason)) {
        telegramReady = false;
        telegramUser = null;
        telegramLastError = "Telegram session expired or duplicated. Please enter a new session or sign in with OTP in Telegram Setup.";
        console.error("\n⚠️ Telegram session expired or duplicated! Please reconnect in Telegram Setup.");
    } else {
        console.error("Unhandled error:", reason?.message || reason);
    }
});

server.listen(PORT, () => {
    console.log(`🚀 TelePlay Server is running on http://localhost:${PORT}`);
    openPlayerPage();
    initTelegramClient().catch((err) => {
        telegramLastError = err?.message || String(err);
        console.error("\n❌ Could not connect to Telegram:", telegramLastError);
    });
});
