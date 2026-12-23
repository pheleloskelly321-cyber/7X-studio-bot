import "dotenv/config";
import readline from "readline";
import pino from "pino";
import admin from "firebase-admin";
import {
  makeWASocket,
  useMultiFileAuthState,
  DisconnectReason,
  fetchLatestBaileysVersion,
} from "@whiskeysockets/baileys";

const {
  PAIRING_PHONE = "",
  AUTH_DIR = "./auth_7x",
  PING_URL = "",
  PING_INTERVAL_MS = "60000",
  RELAY_WEBHOOK_URL = "",
  BOT_SHARED_SECRET = "",
  FIREBASE_PROJECT_ID = "",
  FIREBASE_DATABASE_URL = "",
  FIREBASE_CLIENT_EMAIL = "",
  FIREBASE_PRIVATE_KEY = "",
} = process.env;

if (!admin.apps.length && FIREBASE_DATABASE_URL) {
  admin.initializeApp({
    credential: admin.credential.cert({
      projectId: FIREBASE_PROJECT_ID,
      clientEmail: FIREBASE_CLIENT_EMAIL,
      privateKey: FIREBASE_PRIVATE_KEY.replace(/^"|"$/g, "").replace(/\\n/g, "\n"),
    }),
    databaseURL: FIREBASE_DATABASE_URL,
  });
}
const db = admin.apps.length ? admin.database() : null;

let pingStarted = false;
function startKeepAlive() {
  if (pingStarted || !PING_URL) return;
  pingStarted = true;
  const ms = Number(PING_INTERVAL_MS) || 60_000;
  setInterval(async () => {
    const controller = new AbortController();
    const t = setTimeout(() => controller.abort(), 8000);
    try {
      const r = await fetch(PING_URL, { signal: controller.signal });
      console.log(`[PING] ${PING_URL} -> ${r.status}`);
    } catch (e) {
      console.warn(`[PING ERR] ${e.message}`);
    } finally {
      clearTimeout(t);
    }
  }, ms).unref();
}

function askPhone(question) {
  const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
  return new Promise((resolve) =>
    rl.question(question, (ans) => {
      rl.close();
      resolve(ans.trim());
    })
  );
}

function normalizeDigits(jidOrPhone = "") {
  return String(jidOrPhone).split("@")[0].replace(/\D/g, "");
}

function buildMenu(user = {}, projects = {}) {
  const credits = user.credits_summary || {};
  const sub = user.subscription || {};
  const activeCount = Object.values(projects || {}).filter((p) => !p?.meta?.archived).length;
  return [
    `7X Studio · Kont ou ✅`,
    `Plan: ${sub.plan_code || "FREE"} | Kredi: ${credits.monthly_used ?? 0}/${credits.monthly_limit ?? 250} | Pwojè: ${activeCount}`,
    ``,
    `Ekri yon nimewo:`,
    `1 Balans & kredi`,
    `2 Pwojè mwen yo`,
    `3 Dènye deplwaman`,
    `4 Abònman`,
    `5 Verifikasyon`,
    `6 Estati sèvè`,
    `7 Limit 5è`,
    `8 Istorik kredi`,
    `9 API patnè`,
    `MOUN pou pale ak yon moun`,
  ].join("\n");
}

async function verifyCodeInFirebase(fromPhone, text) {
  if (!db) return null;
  const match = String(text || "").match(/7X\s*[:\-]\s*(\d{6})/i);
  if (!match) return null;

  const indexKey = `7X${match[1]}`;
  const snap = await db.ref(`verification_codes_index/${indexKey}`).get();
  if (!snap.exists()) return "Kòd 7X sa a pa egziste. Jenere yon nouvo kòd sou web app la.";

  const entry = snap.val();
  const now = Date.now();
  if (entry.used) return "Kòd sa a deja itilize. Ekri MENU pou opsyon kont ou.";
  if (now > entry.expires_at) {
    await db.ref(`users/${entry.uid}/whatsapp_verification/status`).set("expired");
    return "Kòd la ekspire. Mande yon nouvo kòd sou web app la.";
  }

  const entryPhone = normalizeDigits(entry.phone_e164);
  const senderPhone = normalizeDigits(fromPhone);
  if (entryPhone && senderPhone && entryPhone !== senderPhone) {
    return "Nimewo WhatsApp sa a pa koresponn ak nimewo ki sou kont lan.";
  }

  const logId = `log_${now}`;
  await db.ref().update({
    [`verification_codes_index/${indexKey}/used`]: true,
    [`users/${entry.uid}/whatsapp_verification/status`]: "verified",
    [`users/${entry.uid}/whatsapp_verification/verified_at`]: now,
    [`users/${entry.uid}/profile/updated_at`]: now,
    [`audit_logs/${logId}`]: {
      uid: entry.uid,
      action: "whatsapp_verified",
      request_id: logId,
      created_at: now,
    },
  });

  const [userSnap, projSnap] = await Promise.all([
    db.ref(`users/${entry.uid}`).get(),
    db.ref(`projects/${entry.uid}`).get(),
  ]);

  return `Mèsi! Nimewo WhatsApp ou verifye sou 7X Studio.\n\n${buildMenu(
    userSnap.val() || {},
    projSnap.val() || {}
  )}`;
}

async function handleMenuCommand(fromPhone, text) {
  if (!db) return null;
  const senderDigits = normalizeDigits(fromPhone);
  const snap = await db.ref("users").get();
  if (!snap.exists()) return null;

  const users = snap.val() || {};
  const found = Object.entries(users).find(
    ([, u]) => normalizeDigits(u?.profile?.phone_e164) === senderDigits
  );
  if (!found) return null;

  const [uid, user] = found;
  const projSnap = await db.ref(`projects/${uid}`).get();
  const projects = projSnap.val() || {};
  const upper = String(text || "").trim().toUpperCase();

  if (upper === "MENU" || upper === "0") return buildMenu(user, projects);
  if (upper === "1") {
    const c = user.credits_summary || {};
    return `Balans kredi: ${c.monthly_used ?? 0}/${c.monthly_limit ?? 250} (limit 5è: ${c.window_5h_limit ?? 50}).`;
  }
  if (upper === "2") {
    const active = Object.values(projects).filter((p) => !p?.meta?.archived);
    return active.length
      ? `Pwojè aktif:\n` + active.map((p) => `• ${p.meta?.title || "San tit"} (${p.meta?.status || "draft"})`).join("\n")
      : "Ou poko gen pwojè aktif.";
  }
  if (upper === "3") {
    const latest = Object.values(projects)[0];
    return latest?.deployment?.url
      ? `Dènye deplwaman: ${latest.deployment.url}`
      : "Poko gen deplwaman anrejistre.";
  }
  if (upper === "4") {
    const s = user.subscription || {};
    return `Abònman: ${s.plan_code || "FREE"} (${s.status || "active"}) - ${s.price_htg ?? 0} HTG.`;
  }
  if (upper === "5") {
    const v = user.whatsapp_verification || {};
    return `Verifikasyon: ${v.status || "pending"} (${v.code || "N/A"}).`;
  }
  if (upper === "6") return "Bot 7X Studio sou liy ✅";
  if (upper === "7") return `Limit 5è: ${user.credits_summary?.window_5h_limit ?? 50} kredi.`;
  if (upper === "8") {
    const lSnap = await db.ref(`credit_ledger/${uid}`).limitToLast(5).get();
    const list = lSnap.exists() ? Object.values(lSnap.val()) : [];
    return list.length
      ? "Dènye mouvman:\n" + list.map((i) => `• ${i.event_type}: ${i.amount}`).join("\n")
      : "Pa gen mouvman kredi ankò.";
  }
  if (upper === "9") return "API patnè disponib nan tablodbò 7X Studio ou.";
  if (upper === "MOUN") return "Demann ou anrejistre. Yon moun ap reponn ou.";
  return null;
}

let isStarting = false;
let pairingRequested = false;

async function startBot() {
  if (isStarting) return;
  isStarting = true;

  try {
    startKeepAlive();
    const authDir = (AUTH_DIR || "").trim() || "./auth_7x";
    const { state, saveCreds } = await useMultiFileAuthState(authDir);
    const { version } = await fetchLatestBaileysVersion();

    const sock = makeWASocket({
      version,
      auth: state,
      logger: pino({ level: "silent" }),
      browser: ["Ubuntu", "Chrome", "22.04.4"],
    });

    const phone =
      normalizeDigits(PAIRING_PHONE) ||
      (process.stdin.isTTY
        ? normalizeDigits(await askPhone("Mete nimewo WhatsApp (eg 50930000000): "))
        : "");

    sock.ev.on("creds.update", saveCreds);

    sock.ev.on("connection.update", async ({ connection, lastDisconnect }) => {
      if (connection === "connecting" && !sock.authState.creds.registered && !pairingRequested) {
        if (!phone) {
          console.error("[PAIRING ERR] PAIRING_PHONE manke.");
          return;
        }
        pairingRequested = true;
        setTimeout(async () => {
          try {
            const code = await sock.requestPairingCode(phone);
            console.log(`\n[PAIRING CODE] Antre kòd sa a sou WhatsApp -> Linked Devices: ${code}\n`);
          } catch (e) {
            pairingRequested = false;
            console.error("[PAIRING ERR]", e.message);
          }
        }, 3000);
      }

      if (connection === "open") {
        pairingRequested = false;
        console.log("[7X BOT] Konekte sou WhatsApp ✅");
      }

      if (connection === "close") {
        pairingRequested = false;
        const code = lastDisconnect?.error?.output?.statusCode;
        const shouldReconnect = code !== DisconnectReason.loggedOut;
        console.log("[7X BOT] Dekonekte, rekonekte:", shouldReconnect, "code:", code);
        isStarting = false;
        if (shouldReconnect) {
          setTimeout(() => startBot(), 3000);
        }
      }
    });

    sock.ev.on("messages.upsert", async ({ messages, type }) => {
      if (type !== "notify") return;
      for (const msg of messages) {
        if (!msg.message || msg.key.fromMe) continue;
        const jid = msg.key.remoteJid;
        if (!jid || jid.endsWith("@g.us")) continue;

        const text =
          msg.message.conversation ||
          msg.message.extendedTextMessage?.text ||
          "";
        if (!text.trim()) continue;

        const fromPhone = `+${normalizeDigits(jid)}`;
        let reply = await verifyCodeInFirebase(fromPhone, text);

        if (!reply && RELAY_WEBHOOK_URL) {
          try {
            const r = await fetch(RELAY_WEBHOOK_URL, {
              method: "POST",
              headers: {
                "Content-Type": "application/json",
                ...(BOT_SHARED_SECRET ? { "x-bot-secret": BOT_SHARED_SECRET } : {}),
              },
              body: JSON.stringify({ from_phone: fromPhone, text }),
            });
            if (r.ok) {
              const data = await r.json();
              reply = data?.reply_message || null;
            }
          } catch (e) {
            console.warn("[RELAY ERR]", e.message);
          }
        }

        if (!reply) {
          reply = await handleMenuCommand(fromPhone, text);
        }

        if (reply) {
          await sock.sendMessage(jid, { text: reply });
        }
      }
    });
  } finally {
    isStarting = false;
  }
}

startBot();
