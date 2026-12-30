import { mergeRecords } from "../lib/merge";
import { createHash } from "node:crypto";
import { isValidJalaaliDate, toGregorian } from "jalaali-js";
import {
  day,
  hour,
  normalize,
  tgClassLabels,
  type Analysis,
  type ExtractedSummary,
  type Freight,
  type RecordItem,
  type Source,
} from "../lib/freight";
import { classifyRules } from "./classifier";
import { engineInfo, type EngineResult } from "./engine";
import { detectSpam } from "./spam";
import { cargo, places } from "./lexicon";

export const hash = (text: string) =>
  createHash("sha256").update(text).digest("hex").slice(0, 32);
const cities =
  "رشت ساری بابل آمل گرگان زنجان اردبیل همدان سنندج بیرجند کرمان ایلام خرم‌آباد شهرکرد بجنورد سمنان شاهرود یاسوج کاشان ملایر بروجرد زابل آبادان خرمشهر اندیمشک دزفول شوشتر شوش قشم کیش لار مرودشت ساوجبلاغ شهریار اسلامشهر رباط‌کریم ورامین پاکدشت پرند دماوند ملارد بومهن نیشابور سبزوار تربت‌حیدریه میبد یزد اردکان بندرانزلی مراغه مهاباد خوی مریوان بانه لاهیجان بم رفسنجان جیرفت ایرانشهر همدان گنبدکاووس خمین برازجان کازرون جهرم دامغان ملایر".split(
    " ",
  );
const goods =
  "آهن|مواد غذایی|مواد اولیه|مصالح ساختمانی|میوه|پالت|لبنیات|کارتن|سنگ|بار صنعتی|کود|پلاستیک|لوازم منزل|اثاثیه|مبلمان|لوازم خانگی|کلاف|آرد|خوراک دام|بار خشک|سرامیک|فولاد|ماسه|مرغ|نوشابه|کنسانتره|کالا|نفت|ماشین آلات|سبزیجات|چوب".split(
    "|",
  );
const trucks = [
  "تریلی کفی",
  "تریلی چادری",
  "تریلی یخچالی",
  "کامیون جفت",
  "کامیون تک",
  "تک باری",
  "جفت باری",
  "کفی",
  "چادری",
  "چادر",
  "ترانزیت",
  "یخچالی",
  "یخچالدار",
  "یخچال",
  "کمپرسی",
  "تانکر",
  "تریلی",
  "تریلر",
  "کمرشکن",
  "کشنده",
  "مسقف",
  "خاور",
  "نیسان",
  "وانت",
  "ایسوزو",
  "کامیونت",
  "کامیون",
  "ده چرخ",
  "تک",
  "جفت",
  "کانتینر",
  "واگن",
  "شاحنة",
  "شاحنه",
  "фура",
  "машина",
  "tır",
  "kamyon",
  "truck",
  "reefer",
  "flatbed",
  "trailer",
  "container",
];

function lexicon(rows: string[][]) {
  const entries = new Map<string, string[]>();
  for (const [country, ...names] of rows)
    for (const name of names) {
      const key = normalize(String(name));
      if (key && !entries.has(key)) entries.set(key, [country, names[0]]);
    }
  const alternatives = [...entries.keys()]
    .sort((first, second) => second.length - first.length)
    .map((key) => key.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"));
  const pattern = new RegExp(
    `(?<![\\p{L}])(?:${alternatives.join("|")})(?![\\p{L}])`,
    "gu",
  );
  return (text: string) =>
    Array.from(text.matchAll(pattern), (match) => {
      const [country, name] = entries.get(match[0])!;
      return { name, country, index: match.index!, raw: match[0] };
    });
}

const findPlaces = lexicon([
  ...places,
  ...cities.map((city) => ["IR", city]),
  ["IR", "خرم‌آباد", "خرماباد"],
  ["IR", "بندرعباس", "بندرعباس"],
  ["IQ", "سلیمانیه"],
  ["TR", "وان"],
]);
const findGoods = lexicon([
  ...goods.map((name) => ["", name]),
  ...cargo.map((row) => ["", ...row]),
]);
const findTrucks = lexicon(trucks.map((name) => ["", name]));
const offset = 3.5 * hour;
const midnight = (date: number) =>
  Math.floor((date + offset) / day) * day - offset;

function deadline(text: string, published: number, international: boolean) {
  let start = midnight(published);
  const explicit = text.match(
    /(?:^|\D)((?:14|20)\d\d)[-/.](\d{1,2})[-/.](\d{1,2})(?!\d)/,
  );
  const clock = text.match(/(?:تا ساعت|ساعت|until)\s*(\d{1,2})(?::(\d{2}))?/);
  const relative = /امروز|فردا|دیروز|today|tomorrow/.test(text);
  let ambiguous = false;
  if (explicit) {
    let [year, month, date] = explicit.slice(1).map(Number);
    if (year < 1500 && isValidJalaaliDate(year, month, date)) {
      const result = toGregorian(year, month, date);
      year = result.gy;
      month = result.gm;
      date = result.gd;
    }
    const utc = Date.UTC(year, month - 1, date);
    if (
      year < 1900 ||
      new Date(utc).getUTCDate() !== date ||
      month < 1 ||
      month > 12
    )
      ambiguous = true;
    else start = utc - offset;
  } else if (/پس ?فردا/.test(text)) start += 2 * day;
  else if (/فردا|tomorrow/.test(text)) start += day;
  else if (/دیروز/.test(text)) start -= day;
  else if (/شنبه|جمعه|\d{1,2}\/\d{1,2}/.test(text)) ambiguous = true;
  let end = start + day;
  if (clock) {
    let hours = Number(clock[1]);
    const minutes = Number(clock[2] || 0);
    if (hours < 12 && /عصر|شب|بعد از ظهر/.test(text)) hours += 12;
    if (hours > 23 || minutes > 59) ambiguous = true;
    else end = start + hours * hour + minutes * 60000;
  }
  const hardDeadline = Boolean(explicit || relative || clock);
  const expires = hardDeadline
    ? end
    : published + (international ? 48 : /فوری|الان/.test(text) ? 6 : 18) * hour;
  return {
    expires,
    hardDeadline,
    ambiguous: ambiguous || expires > published + 14 * day,
  };
}

export function isTransportNotice(title: string) {
  const subject = normalize(title);
  return (
    /مناقصه|فراخوان|استعلام بها|انتخاب پیمانکار/.test(subject) &&
    /(?:^|[^\p{L}])(?:حمل|بارگیری|ترابری|جابه ?جایی|تخلیه)(?!\p{L})/u.test(
      subject,
    ) &&
    !/مسافر|سرویس کارکنان|ایاب و ذهاب|مزایده|خرید تجهیزات|حمل.{0,8}(?:نصب|اجرا)|تجهیز ناوگان/.test(
      subject,
    )
  );
}

// Only expiry of participation or bid submission closes procurement.
// Questions and other intermediate stages can finish while bidding is open.
function deadlineEnded(text: string) {
  const conditional =
    /(?<!\p{L})(?:اگر|چنانچه|در صورت(?:ی ?که)?|در فرض|هرگاه|به شرط|مشروط به)(?!\p{L})/u;
  return text.split(/[.؛;!؟?]/).some((sentence) => {
    // Commas separate stages, but can also split a condition from its result.
    const condition = sentence.search(conditional);
    if (condition < 0) return submissionEnded(sentence);
    const statement = sentence.slice(0, condition);
    // A separate instruction about appeals does not qualify a stated expiry.
    const instructions = sentence.slice(condition);
    return (
      /[،,]\s*(?:و\s+)?$/.test(statement) &&
      /^(?:اگر|چنانچه|در صورت(?:ی ?که)?) (?:اعتراض|پرسش|سوال|ابهام|شکایت)(?:ی)? دارید[،, ]+/.test(
        instructions,
      ) &&
      submissionEnded(statement)
    );
  });
}

function submissionEnded(text: string) {
  const completed =
    /(?:به پایان رسید|تمام شد|پایان یافت|منقضی شد|سپری شد)(?:ه(?: است)?)?(?!\p{L})/u;
  const submission =
    /^(?:ارسال|تحویل|تسلیم|ارائه|ثبت|دریافت|بارگذاری|اپلود) (?:پاکت|پیشنهاد|اسناد مناقصه|مدارک شرکت)/;
  for (const clause of text.split(/[،,]/)) {
    if (!clause.includes("مهلت")) continue;
    const end = clause.search(completed);
    if (end < 0) continue;
    const before = clause.slice(0, end);
    const start = before.lastIndexOf("مهلت ");
    if (start < 0 || end - start > 100) continue;
    const stage = before.slice(start + "مهلت ".length).trim();
    if (!stage || /^(?:مناقصه|فراخوان|شرکت|مشارکت|ثبت نام)(?: |$)/.test(stage))
      return true;
    if (stage.split(" و ").some((part) => submission.test(part))) return true;
  }
  return false;
}

export const rulesVersion = 4;

const closure =
  /لغو شد|منتفی|بار ?گیری شد|بار رفت|اعلام وصول|بار بسته|تکمیل شد|ماشین گرفت|پیدا شد|رزرو شد|بار نداریم|حمل شد|کنسل|تامین شد|نیاز ندار|نیازی نیست|بار برداشته شد|انجام شد|ارسال شد|بار داده شد|تکمیل ظرفیت|بار تمام شد|cancel(?:l)?ed|load taken|booked|تم الالغاء|груз снят/;
const capacity =
  /دنبال بار|بار می ?خوا|بار لازم|بار خواهان|جویای بار|بار نیاز دار|پذیرش بار|(?:تریلی|کامیون|خاور|نیسان|ماشین|وانت|راننده|کفی|چادری).{0,12}(?:خالی|اماده بارگیری|اماده حمل)|خالی هست|اعلام امادگی|خدمات حمل|حمل بار شما|looking for (?:a )?load|empty truck|truck available|شاحنة فارغة|ищу груз|boş araç/;
const promotion =
  /فروش (?:تریلی|کامیون|خاور)|بیمه باربری|تبلیغات|دانلود اپلیکیشن|مزایده|فهرست شرکت|لیست باربری|استعلام (?:قیمت|کرایه)|بیمه رایگان|مشتریان جدید|کاریابی|استخدام راننده|به گزارش|پایگاه خبری|خبرگزاری|چیست|news code|read more/;
const request =
  /اعلام بار|بار (?:دار|موجود|اماده|فوری)|نیازمند (?:حمل|کامیون|ماشین|تریلی|خاور|نیسان|وانت)|نیاز به (?:حمل|کامیون|ماشین|تریلی|خاور|نیسان|وانت)|درخواست (?:حمل|ماشین)|حمل فوری|مشاهده جزییات بار|مشاهده جزئیات بار|truck needed|need (?:a )?truck|load available|freight request|مطلوب شاحن[ةه]|نحتاج شاحن[ةه]|нужн[аы] (?:машин|фур)|(?:tır|kamyon) aranıyor/;

type Evidence = {
  sourceExpiry?: number;
  source?: string;
  url?: string;
  publicationEstimated?: boolean;
};

// Also evaluate saved analyses from earlier versions on read, before grouping.
function qualify(
  info: Analysis,
  raw: string,
  context: Evidence,
  published: number,
): Analysis {
  if (info.status === "signal") return info;
  const text = normalize(raw);
  const estimated =
    context.publicationEstimated ?? /^(web|tender):/.test(context.source ?? "");
  const result = { ...info, publicationEstimated: estimated };
  const expiry = context.sourceExpiry ?? info.sourceExpiry;
  if (expiry) {
    result.sourceExpiry = expiry;
    result.expires = info.hardDeadline
      ? Math.min(info.expires, expiry)
      : expiry;
    result.hardDeadline = true;
  }
  function reject(
    status: "review" | "closed" | "other",
    reason: string,
  ): Analysis {
    return {
      ...result,
      status,
      score: status === "review" ? info.score : 0,
      reasons: [reason, ...info.reasons],
    };
  }
  const notice =
    context.source?.startsWith("feed:") &&
    isTransportNotice(raw.split("\n", 1)[0]);
  if (!notice) {
    if (info.status === "closed") return result;
    if (closure.test(text))
      return reject("closed", "پایان یا لغو حمل گزارش شده است.");
  }
  if (detectSpam(text).isSpam)
    return reject("other", "نشانه‌های متعدد هرزنامه در پیام وجود دارد.");
  if (notice) {
    if (
      /(?:لغو|ابطال) (?:اگهی )?(?:مناقصه|فراخوان)/.test(text) ||
      /(?:مناقصه|فراخوان)(?: (?:مذکور|فوق|یاد شده|حمل|عمومی|جاری|حاضر|به طور رسمی)){0,3} (?:منتفی|باطل|ملغی|کنسل|لغو|منقضی) (?:شد|است|گردید|اعلام شد)/.test(
        text,
      ) ||
      deadlineEnded(text)
    )
      return reject("closed", "لغو یا پایان مهلت فراخوان گزارش شده است.");
    // Keep notices available for review through the import window unless dated.
    if (!result.hardDeadline) result.expires = published + 31 * day;
    return reject(
      "review",
      "فراخوان حمل شناسایی شد. مهلت و شرایط شرکت را در آگهی اصلی بررسی کنید.",
    );
  }
  if (capacity.test(text))
    return reject("other", "عرضهٔ ناوگان یا بارخواهی راننده");
  if (promotion.test(text))
    return reject("other", "محتوای خبری، آموزشی یا تبلیغاتی");
  if (context.source?.startsWith("tender:")) {
    if (/حمل|بارگیری|ترابری|جابه جایی|تخلیه/.test(text))
      return reject(
        "review",
        "مناقصهٔ حمل است. تاریخ و شرایط شرکت را در منبع بررسی کنید.",
      );
    return reject("other", "موضوع حمل در مناقصه احراز نشد.");
  }
  if (info.status !== "active" && info.status !== "review") return result;
  if (estimated)
    return reject(
      "review",
      "زمان انتشار در منبع مشخص نیست. زمان نمایش‌داده‌شده زمان دریافت است.",
    );
  if (info.status !== "active") return result;
  if (
    !info.origin ||
    !info.destination ||
    normalize(info.origin) === normalize(info.destination) ||
    info.scope === "unknown"
  )
    return reject("review", "مبدأ و مقصد متمایز و مرتبط با ایران احراز نشد.");
  const routeFields = /مبدا|بارگیری/.test(text) && /مقصد|تخلیه/.test(text);
  const detailedLoad =
    Boolean(info.weight && (info.vehicle || info.product)) ||
    Boolean(info.vehicle && info.product && info.phone);
  if (!request.test(text) && !routeFields && !detailedLoad)
    return reject("review", "شواهد درخواست مشخص حمل کافی نیست.");
  if (
    context.source &&
    !info.phone &&
    !/^https?:\/\//i.test(context.url || "") &&
    !/(?:https?:\/\/|@[a-z0-9_]{5,})/i.test(raw)
  )
    return reject("review", "راه تماس یا پیوند پیگیری در دسترس نیست.");
  if (info.aiAnomaly?.isAnomaly && info.aiAnomaly.severity === "high")
    return reject("review", "هشدار جدی در بررسی تکمیلی ثبت شده است.");
  return result;
}

export function analyze(
  raw: string,
  published: number,
  news = false,
  engine: EngineResult | null = null,
  context: Evidence = {},
): Analysis {
  const rules = news ? null : classifyRules(raw);
  const powered = engine;
  const engineDriven = news ? null : powered;
  const engineFields = powered?.extracted ?? null;
  const text = normalize(raw);
  const matches = findPlaces(text);
  const stops = matches.filter(
    (place, index) =>
      matches.findIndex((other) => other.name === place.name) === index,
  );
  const detailed = stops.filter(
    (place) =>
      !places
        .slice(105)
        .some(
          (country) =>
            country[1] === place.name &&
            stops.some(
              (other) => other !== place && other.country === place.country,
            ),
        ),
  );
  const from =
    detailed.find((place) =>
      /(?:مبدا|بارگیری از|از|from)\s*[:：-]?\s*$/.test(
        text.slice(0, place.index),
      ),
    ) || detailed[0];
  const to =
    detailed.find(
      (place) =>
        place !== from &&
        /(?:مقصد|به|تخلیه|to)\s*[:：-]?\s*$/.test(text.slice(0, place.index)),
    ) || detailed.find((place) => place !== from);
  const fields = rules?.fields || null;
  const origin =
    engineFields?.originText ||
    engineFields?.origin ||
    from?.name ||
    fields?.originText ||
    "";
  const destination =
    engineFields?.destinationText ||
    engineFields?.destination ||
    to?.name ||
    fields?.destinationText ||
    "";
  const iran =
    stops.some((place) => place.country === "IR") ||
    fields?.originCountry === "IR" ||
    fields?.destinationCountry === "IR" ||
    Boolean(
      engineFields &&
      (engineFields.originCountry === "IR" ||
        engineFields.destinationCountry === "IR"),
    );
  const transit = /ترانزیت از ایران|از طریق ایران|via iran/.test(text);
  const relevant =
    (iran && (from?.country === "IR" || to?.country === "IR" || transit)) ||
    Boolean(
      fields &&
      (fields.originCountry === "IR" || fields.destinationCountry === "IR"),
    ) ||
    Boolean(
      engineFields &&
      (engineFields.originCountry === "IR" ||
        engineFields.destinationCountry === "IR" ||
        transit),
    );
  const international =
    stops.some((place) => place.country !== "IR") ||
    Boolean(fields?.international) ||
    (engineDriven?.international === true && destination.length > 0) ||
    Boolean(
      engineFields &&
      engineFields.originCountry &&
      engineFields.destinationCountry &&
      engineFields.originCountry !== engineFields.destinationCountry,
    );
  const scope =
    !relevant || !destination
      ? "unknown"
      : international
        ? "international"
        : "domestic";
  const vehicle =
    findTrucks(text)[0]?.name ||
    engineFields?.vehicleLabel ||
    fields?.vehicleType ||
    "";
  const cargoLabel = raw
    .match(/(?:نوع\s*بار|کالا|محموله)[ \t]*[:：][ \t]*([^\n\r|،]{2,55})/u)?.[1]
    .trim();
  const product =
    cargoLabel ||
    findGoods(text).find((hit) => hit.name !== "کالا")?.name ||
    engineFields?.commodityText ||
    fields?.commodityText ||
    "";
  const quantity = text.match(
    /(?<![\d.])(\d{1,5}(?:[٫.]\d+)?)\s*(تن(?:ی)?(?![\p{L}])|کیلو(?:گرم)?|tons?\b|kg\b|tonnes?\b|тонн(?:а|ы)?|طن)/u,
  );
  const weight =
    engineFields?.quantityT != null
      ? `${engineFields.quantityT} تن`
      : quantity
        ? `${quantity[1]} ${/کیلو|kg/.test(quantity[2]) ? "کیلوگرم" : "تن"}`
        : fields?.quantityT != null
          ? `${fields.quantityT} تن`
          : "";
  const phone =
    text
      .match(/(?<!\d)(?:\+?98|0)[ ().-]?9(?:[ ().-]?\d){9}(?!\d)/)?.[0]
      .replace(/[ ().-]/g, "")
      .replace(/^\+?98/, "0") ||
    engineFields?.phones[0] ||
    fields?.phones[0] ||
    "";
  const closed = closure.test(text);
  const supply = capacity.test(text);
  const direct =
    request.test(text) ||
    /نیازمند|نیاز به|نیاز داریم|می ?خواهیم|می ?خوام|لازم داریم|بارگیری|کرایه/.test(
      text,
    );
  const rulesDemand =
    rules?.klass === "DEMAND_SHIPPER" || rules?.klass === "DEMAND_BROKER";
  const rulesSupply = rules?.klass === "SUPPLY_OR_OTHER";
  const engineDemand =
    engineDriven?.label === "DEMAND_SHIPPER" ||
    engineDriven?.label === "DEMAND_BROKER";
  const engineSupply = engineDriven?.label === "SUPPLY_OR_OTHER";
  const demand = direct || rulesDemand || engineDemand;
  const unclear = detailed.length > 2 && !transit;
  const { expires, hardDeadline, ambiguous } = deadline(
    text,
    published,
    international,
  );
  const evidence = Boolean(
    demand || (vehicle && (weight || product) && destination),
  );
  const commercial = /استخدام|مناقصه/.test(text) || promotion.test(text);
  const score = Math.min(
    100,
    (demand ? 30 : 0) +
      (scope !== "unknown" ? 25 : 0) +
      (vehicle ? 12 : 0) +
      (weight ? 10 : 0) +
      (product ? 10 : 0) +
      (phone ? 8 : 0) +
      (hardDeadline ? 5 : 0),
  );
  const reasons: string[] = [];
  let status: Analysis["status"] = "review";
  if (news) {
    status = "signal";
    reasons.push("خبر اقتصادی نشانهٔ بازار است، نه سفارش حمل.");
  } else if (
    (closed || powered?.closed) &&
    !(
      context.source?.startsWith("feed:") &&
      isTransportNotice(raw.split("\n", 1)[0])
    )
  ) {
    status = "closed";
    reasons.push("عبارت لغو یا اتمام بار یافت شد.");
  } else if (
    supply ||
    commercial ||
    (!engineDemand &&
      (rulesSupply || engineSupply) &&
      !(
        request.test(text) &&
        scope !== "unknown" &&
        !unclear &&
        !rules?.reasons.supply.length &&
        (vehicle || weight || product)
      )) ||
    (!iran && stops.length >= 2 && !transit) ||
    (!evidence && !vehicle && !weight)
  ) {
    status = "other";
    reasons.push(
      supply || rulesSupply || engineSupply
        ? "نشانهٔ ناوگان خالی یا بارخواهی راننده"
        : commercial
          ? "آگهی تجاری یا مناقصه"
          : "درخواست حمل مرتبط با ایران احراز نشد.",
    );
    if ((rulesSupply || engineSupply) && !supply)
      reasons.push(
        powered
          ? "موتور کشف بار: پیام درخواست حمل نیست (عرضه یا محتوای دیگر)."
          : "قواعد کشف بار: پیام درخواست حمل نیست (عرضه یا محتوای دیگر).",
      );
  } else {
    if (scope === "unknown") reasons.push("مسیر مرتبط با ایران کامل نیست.");
    if (unclear) reasons.push("چند مسیر احتمالی در یک پیام وجود دارد.");
    if (ambiguous) reasons.push("تاریخ یا ساعت بارگیری نیاز به بررسی دارد.");
    if (direct)
      reasons.push("عبارت درخواست حمل یا اعلام بار در متن وجود دارد.");
    if (rulesDemand && !direct)
      reasons.push("قواعد کشف بار: تقاضای صاحب بار یا واسطه تشخیص داده شد.");
    if (vehicle) reasons.push(`ناوگان درخواستی: ${vehicle}`);
    if (weight) reasons.push(`وزن اعلامی: ${weight}`);
    if (
      evidence &&
      scope !== "unknown" &&
      !unclear &&
      !ambiguous &&
      score >= 65 &&
      (vehicle || product || weight)
    )
      status = "active";
    else reasons.push("پیش از اقدام، جزئیات را با منبع بررسی کنید.");
    reasons.push(
      hardDeadline
        ? "مهلت از تاریخ یا ساعت متن استخراج شد."
        : "مهلت برآوردی است؛ زمان قطعی در متن نیست.",
    );
  }
  const fingerprint = hash(
    phone && destination && (vehicle || product)
      ? [origin, destination, product, weight, vehicle, phone].join("|")
      : text.replace(/https?:\/\/\S+|@\w+/g, "").trim(),
  );
  if (powered) {
    const summary = `موتور کشف بار: ${tgClassLabels[powered.label]} (اطمینان ${Math.round(
      powered.confidence * 100,
    )}٪، نوع ${powered.kind || "نامشخص"}).`;
    if (news) reasons.push(summary);
    else reasons.unshift(summary);
    for (const flag of powered.riskFlags.slice(0, 3))
      reasons.push(`پرچم خطر موتور: ${flag.message}`);
    if (powered.cargo?.questions.length)
      reasons.push(
        `پرسش‌های دانشنامه کالا: ${powered.cargo.questions.slice(0, 2).join("؛ ")}`,
      );
  }
  const extracted: ExtractedSummary | undefined =
    engineFields ??
    (fields
      ? {
          origin: fields.origin,
          originText: fields.originText,
          originCountry: fields.originCountry,
          destination: fields.destination,
          destinationText: fields.destinationText,
          destinationCountry: fields.destinationCountry,
          commodity: fields.commodity,
          commodityText: fields.commodityText,
          quantityT: fields.quantityT,
          containers: fields.containers,
          mode: fields.mode,
          incoterm: fields.incoterm,
          hsCode: fields.hsCode,
          phones: fields.phones,
          international: fields.international,
          internationalReason: fields.internationalReason,
          issuerName: fields.issuerName,
        }
      : undefined);
  return qualify(
    {
      rulesVersion,
      origin,
      destination,
      product,
      weight,
      vehicle,
      phone,
      status,
      reasons,
      scope,
      expires,
      hardDeadline,
      fingerprint,
      score: ["other", "signal", "closed"].includes(status) ? 0 : score,
      klass: engineDriven?.label ?? rules?.klass ?? undefined,
      classConfidence:
        engineDriven?.confidence ?? rules?.confidence ?? undefined,
      extracted,
      engine: powered ? engineInfo(powered) : undefined,
    },
    raw,
    context,
    published,
  );
}

export function qualifyRecord(row: RecordItem) {
  const analysis = qualifiedAnalysis(row);
  return { ...row, analysis };
}
function qualifiedAnalysis(row: RecordItem) {
  return row.analysis.rulesVersion === rulesVersion &&
    !row.analysis.aiAnomaly?.isAnomaly
    ? row.analysis
    : qualify(
        row.analysis,
        row.text,
        {
          source: row.source,
          url: row.url,
          publicationEstimated: row.analysis.publicationEstimated,
        },
        row.published,
      );
}

export function consolidate(
  rows: RecordItem[],
  sources: Source[],
  now: number,
): Freight[] {
  return mergeRecords(rows.map(qualifyRecord), sources, now);
}
