import makeWASocket, {
  useMultiFileAuthState,
  fetchLatestBaileysVersion,
  WASocket,
} from "@whiskeysockets/baileys";
import stringSimilarity from "string-similarity";
import qrcode from "qrcode-terminal";

// ---------- סוגי מוצר / רשימה ----------
type Product = {
  id: string;
  name: string;
  price: number;
  keywords: string[];
  sizes?: string[];
};

const products: Product[] = [
  {
    id: "plate_large",
    name: "צלחת גדולה",
    price: 12,
    keywords: ["צלחת", "גדולה", "הגשה", "עיקרית"],
    sizes: ["26x26", "27x27"],
  },
  {
    id: "plate_small",
    name: "צלחת קטנה",
    price: 8,
    keywords: ["צלחת", "קטנה", "קינוח", "אישית"],
    sizes: ["18x18"],
  },
];

// ---------- State לכל משתמש ----------
type PendingItem = {
  originalLine: string;
  product: Product;
  missingSizes: boolean;
  options: { sizes: string[] };
  answer: { size?: string };
  quantity: number;
};

const userState: Record<
  string,
  {
    pending: PendingItem[];
    resolved: any[];
    waitingForAnswer: boolean;
    remainingLines: string[];
  }
> = {};

// ---------- פונקציות עזר ----------
function normalize(text: string) {
  return text
    .toLowerCase()
    .replace(/[״"]/g, "")
    .replace(/\*/g, "x")
    .replace(/\s+/g, " ")
    .trim();
}
function extractSizes(text: string): string[] {
  return text.match(/\d{2}x\d{2}/g) || [];
}
function extractQuantity(text: string): { qty: number; rest: string } {
  const match = text.match(/^(\d+)\s+(.*)$/);
  if (match) return { qty: parseInt(match[1]), rest: match[2] };
  return { qty: 1, rest: text };
}

// ---------- Semantic Match ----------
function semanticMatch(input: string) {
  const query = normalize(input);
  const querySizes = extractSizes(query);

  let bestScore = 0;
  let bestProduct: Product | null = null;

  for (const product of products) {
    let score = 0;
    if (product.sizes && querySizes.length)
      for (const size of querySizes)
        if (product.sizes.includes(size)) score += 0.5;
    for (const kw of product.keywords) if (query.includes(kw)) score += 0.2;
    const fuzzy = stringSimilarity.compareTwoStrings(
      query,
      normalize(product.name)
    );
    score += fuzzy * 0.3;
    if (score > bestScore) {
      bestScore = score;
      bestProduct = product;
    }
  }

  if (bestProduct) {
    const missingSizes = bestProduct.sizes && querySizes.length === 0;
    if (missingSizes) {
      return {
        action: "ask",
        product: bestProduct,
        missingSizes,
        options: {
          sizes: bestProduct.sizes || [],
        },
        answer: {} as any,
      };
    }
  }
  return {
    action: "resolve",
    product: bestProduct,
    confidence: Math.min(bestScore, 1),
  };
}

// ---------- בניית הודעת הבהרה ----------
function buildClarificationMessage(item: PendingItem) {
  let msg = `כדי לדייק את ההזמנה עבור "${item.originalLine}", אשמח לדעת:\n`;

  // שאל רק על מה שחסר
  if (item.missingSizes && !item.answer.size) {
    msg += `📏 מה המידה? (${item.options.sizes.join(" / ")})`;
  }

  return msg.trim();
}

// ---------- טיפול ברשימת הזמנה ----------
function handleOrderList(userId: string, orderText: string) {
  const lines = orderText.split("\n").filter((l) => l.trim() !== "");
  if (!userState[userId])
    userState[userId] = {
      pending: [],
      resolved: [],
      waitingForAnswer: false,
      remainingLines: [],
    };

  // אם מחכים לתשובה, שמור את ההזמנה החדשה
  if (userState[userId].waitingForAnswer) {
    return ["אני מחכה לתשובה על השאלה הקודמת. בבקשה תענה קודם על מה ששאלתי 😊"];
  }

  // הוסף את השורות לתור
  userState[userId].remainingLines.push(...lines);

  return processNextLine(userId);
}

// ---------- עיבוד שורה הבאה ----------
function processNextLine(userId: string): string[] {
  const responses: string[] = [];

  while (userState[userId].remainingLines.length > 0) {
    const line = userState[userId].remainingLines.shift()!;
    const { qty, rest } = extractQuantity(line);

    // semantic match
    const match = semanticMatch(rest);

    if (match.action === "ask") {
      // שמירת pending
      const pendingItem: PendingItem = {
        originalLine: line,
        product: match.product!,
        missingSizes: match.missingSizes!,
        options: match.options!,
        answer: {},
        quantity: qty,
      };
      userState[userId].pending.push(pendingItem);
      userState[userId].waitingForAnswer = true;

      responses.push(buildClarificationMessage(pendingItem));
      break; // עצור כאן וחכה לתשובה
    } else if (match.action === "resolve") {
      userState[userId].resolved.push({
        product: match.product,
        quantity: qty,
      });

      responses.push(
        `✅ ${qty} x ${match.product?.name} - ${match.product?.price} ₪ ליחידה`
      );
      // המשך ללולאה הבאה
    }
  }

  return responses;
}

// ---------- טיפול בהודעות (Retry) ----------
function handleRetry(userId: string, text: string): string | null {
  if (!userState[userId] || userState[userId].pending.length === 0) return null;
  const item = userState[userId].pending[0]; // מטפל בפריט הראשון שחסר מידע

  // בדוק אם זו בקשה לסיכום
  if (text.toLowerCase().includes("סיכום")) {
    return getOrderSummary(userId);
  }

  let foundAnswer = false;

  if (item.missingSizes && !item.answer.size) {
    const sizes = extractSizes(text);
    if (sizes.length) {
      item.answer.size = sizes[0];
      foundAnswer = true;
    }
  }

  // אם לא מצאנו תשובה בהודעה הנוכחית
  if (!foundAnswer) {
    return buildClarificationMessage(item);
  }

  // בדוק אם יש את כל התשובות
  const ready = !item.missingSizes || item.answer.size;

  if (ready) {
    // התשובה שלמה - הסר מה-pending והוסף ל-resolved
    userState[userId].pending.shift();
    userState[userId].waitingForAnswer = false;
    userState[userId].resolved.push({
      product: item.product,
      quantity: item.quantity,
      size: item.answer.size,
    });

    const confirmMsg = `✅ ${item.quantity} x ${item.product.name} (מידה: ${
      item.answer.size || "-"
    }) - ${item.product.price} ₪ ליחידה`;

    // המשך לשורה הבאה אם יש
    const nextResponses = processNextLine(userId);
    if (nextResponses.length > 0) {
      return [confirmMsg, ...nextResponses].join("\n\n");
    }
    return confirmMsg;
  } else {
    // עדיין חסרים פרטים - שאל שוב רק על מה שחסר
    return buildClarificationMessage(item);
  }
}

// ---------- סיכום הזמנה ----------
function getOrderSummary(userId: string) {
  if (!userState[userId]) return "אין הזמנה פעילה.";
  const items = userState[userId].resolved;
  if (items.length === 0) return "אין מוצרים שהושלמו.";
  let total = 0;
  let msg = "📋 סיכום הזמנה:\n";
  for (const it of items) {
    const price = it.product.price * it.quantity;
    total += price;
    msg += `- ${it.quantity} x ${it.product.name} ${
      it.size || ""
    } = ${price} ₪\n`;
  }
  msg += `💰 סה"כ: ${total} ₪`;
  return msg;
}

// ---------- חיבור ל-WA ----------
async function startBot() {
  const { state, saveCreds } = await useMultiFileAuthState("auth_info");
  const { version } = await fetchLatestBaileysVersion();
  const sock: WASocket = makeWASocket({
    version,
    auth: state,
    printQRInTerminal: true,
  });

  sock.ev.on("messages.upsert", async (m) => {
    if (!m.messages) return;
    const msg = m.messages[0];
    console.log("messages.upsert", msg.key);
    if (!msg.message || !msg.key.remoteJid) return;

    // התעלם מהודעות מהבוט עצמו
    if (msg.key.fromMe) return;

    const from = msg.key.remoteJid;
    const text = msg.message.conversation || "";

    // התעלם מהודעות ריקות
    if (!text || text.trim() === "") return;

    console.log(`📨 הודעה מ-${from}: ${text}`);

    let response: string | null = null;
    if (userState[from] && userState[from].waitingForAnswer) {
      response = handleRetry(from, text);
    } else {
      const resList = handleOrderList(from, text);
      response = resList.join("\n");
    }

    if (response) {
      console.log(`📤 שולח תשובה: ${response}`);
      await sock.sendMessage(from, { text: response });
    }
  });

  sock.ev.on("connection.update", (update) => {
    console.log("Connection update:", update);

    if (update.qr) {
      console.log("📱 סרוק את ה‑QR עם WhatsApp:");
      qrcode.generate(update.qr, { small: true });
    }

    if (update.connection === "open") {
      console.log("✅ מחובר ל‑WhatsApp Web!");
    }

    if (update.connection === "close") {
      console.log("❌ Connection closed, reconnecting in 5 seconds...");
      setTimeout(() => startBot(), 5000);
    }
  });

  sock.ev.on("creds.update", saveCreds);
}

startBot();
