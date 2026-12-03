/**
 * PranaJiva's own 2027 seasonal diet calendar (Ritucharya / आहार कैलेंडर), transcribed from the published PDF.
 * Owner-supplied planning evidence: it says what the brand plans to talk about each month, not what people
 * search. Hindu months only roughly match Gregorian months (the calendar says so itself), and every monthly
 * "avoid" is a traditional belief, not a universal prohibition.
 */

export const CALENDAR = {
  title: "PranaJiva 2027 आहार कैलेंडर (Ritucharya)",
  url: "https://pranajiva.in/downloads/ritucharya-2027.pdf",
  year: 2027,
}

export type Ritu = "shishir" | "vasant" | "grishma" | "varsha" | "sharad" | "hemant"

/** English wording for search phrases. */
export const RITU: Record<Ritu, { hi: string; en: string; season: string }> = {
  shishir: { hi: "शिशिर", en: "Shishir", season: "late winter" },
  vasant: { hi: "वसंत", en: "Vasant", season: "spring" },
  grishma: { hi: "ग्रीष्म", en: "Grishma", season: "summer" },
  varsha: { hi: "वर्षा", en: "Varsha", season: "monsoon" },
  sharad: { hi: "शरद", en: "Sharad", season: "autumn" },
  hemant: { hi: "हेमंत", en: "Hemant", season: "early winter" },
}

export interface CalendarMonth {
  month: number /* 1–12, Gregorian */
  hinduMonths: Array<{ hi: string; latin: string }>
  ritu: Ritu[] /* in order: [from, to] when the month is a transition */
  rituLabel: string /* as printed */
  focus: string
  bestFoods: string
  /** Traditional monthly avoidances, one per Hindu month: [Hindu month, item (Hindi), item (Hinglish)] */
  avoid: Array<{ month: string; hi: string; latin: string; food: boolean }>
}

export const MONTHS: CalendarMonth[] = [
  { month: 1, hinduMonths: [{ hi: "पौष", latin: "paush" }, { hi: "माघ", latin: "magh" }], ritu: ["hemant", "shishir"], rituLabel: "शिशिर की ओर संक्रमण", focus: "ठंड में पौष्टिक, गर्म और संतुलित भोजन लें।", bestFoods: "बाजरा, मूँग दाल, तिल, मेवे, मौसमी सब्जियाँ, गर्म पानी", avoid: [{ month: "paush", hi: "धनिया", latin: "dhaniya", food: true }, { month: "magh", hi: "मिश्री", latin: "mishri", food: true }] },
  { month: 2, hinduMonths: [{ hi: "माघ", latin: "magh" }, { hi: "फाल्गुन", latin: "phalgun" }], ritu: ["shishir", "vasant"], rituLabel: "शिशिर से वसंत की ओर", focus: "हल्का, संतुलित और आसानी से पचने वाला भोजन लें।", bestFoods: "मूँग दाल, मौसमी सब्जियाँ, बाजरा, फल, सीमित मात्रा में मेवे", avoid: [{ month: "magh", hi: "मिश्री", latin: "mishri", food: true }, { month: "phalgun", hi: "चना", latin: "chana", food: true }] },
  { month: 3, hinduMonths: [{ hi: "फाल्गुन", latin: "phalgun" }, { hi: "चैत्र", latin: "chaitra" }], ritu: ["vasant"], rituLabel: "वसंत", focus: "मौसम बदलने पर हल्का व संतुलित भोजन चुनें।", bestFoods: "मूँग, मसूर, मौसमी सब्जियाँ, अनार तथा उपलब्ध फल", avoid: [{ month: "phalgun", hi: "चना", latin: "chana", food: true }, { month: "chaitra", hi: "गुड़", latin: "gud", food: true }] },
  { month: 4, hinduMonths: [{ hi: "चैत्र", latin: "chaitra" }, { hi: "वैशाख", latin: "vaishakh" }], ritu: ["vasant", "grishma"], rituLabel: "वसंत से ग्रीष्म", focus: "बढ़ती गर्मी में जल और हल्के भोजन पर ध्यान दें।", bestFoods: "लौकी, तोरी, खीरा, मौसमी फल, मूँग दाल, सुरक्षित पेयजल", avoid: [{ month: "chaitra", hi: "गुड़", latin: "gud", food: true }, { month: "vaishakh", hi: "तेल", latin: "tel", food: true }] },
  { month: 5, hinduMonths: [{ hi: "वैशाख", latin: "vaishakh" }, { hi: "ज्येष्ठ", latin: "jyeshtha" }], ritu: ["grishma"], rituLabel: "ग्रीष्म", focus: "तेज गर्मी में जल संतुलन और दिनचर्या पर ध्यान दें।", bestFoods: "खीरा, तरबूज, लौकी, तोरी, मौसमी फल तथा घर का ताजा भोजन", avoid: [{ month: "vaishakh", hi: "तेल", latin: "tel", food: true }, { month: "jyeshtha", hi: "लंबी यात्रा", latin: "lambi yatra", food: false }] },
  { month: 6, hinduMonths: [{ hi: "ज्येष्ठ", latin: "jyeshtha" }, { hi: "आषाढ़", latin: "ashadh" }], ritu: ["grishma", "varsha"], rituLabel: "ग्रीष्म से वर्षा", focus: "भोजन के सुरक्षित भंडारण और स्वच्छ पानी पर ध्यान दें।", bestFoods: "ताजा खिचड़ी, मूँग दाल, चावल, अच्छी तरह पकी सब्जियाँ", avoid: [{ month: "jyeshtha", hi: "लंबी यात्रा", latin: "lambi yatra", food: false }, { month: "ashadh", hi: "बेल फल", latin: "bel", food: true }] },
  { month: 7, hinduMonths: [{ hi: "आषाढ़", latin: "ashadh" }, { hi: "सावन", latin: "sawan" }], ritu: ["varsha"], rituLabel: "वर्षा", focus: "स्वच्छ, ताजा एवं अच्छी तरह पका भोजन लें।", bestFoods: "खिचड़ी, मूँग दाल, लौकी, तोरी, अच्छी तरह पकी मौसमी सब्जियाँ", avoid: [{ month: "ashadh", hi: "बेल फल", latin: "bel", food: true }, { month: "sawan", hi: "साग", latin: "saag", food: true }] },
  { month: 8, hinduMonths: [{ hi: "सावन", latin: "sawan" }, { hi: "भादों", latin: "bhadon" }], ritu: ["varsha"], rituLabel: "वर्षा", focus: "पाचन-सहनशीलता तथा भोजन की स्वच्छता का ध्यान रखें।", bestFoods: "पकी दाल, चावल, लौकी, ताजी और अच्छी तरह पकी सब्जियाँ", avoid: [{ month: "sawan", hi: "साग", latin: "saag", food: true }, { month: "bhadon", hi: "दही", latin: "dahi", food: true }] },
  { month: 9, hinduMonths: [{ hi: "भादों", latin: "bhadon" }, { hi: "क्वार", latin: "kwar" }], ritu: ["varsha", "sharad"], rituLabel: "वर्षा से शरद", focus: "बदलते मौसम में भोजन का संतुलन रखें।", bestFoods: "मूँग दाल, पकी सब्जियाँ, अनार, अन्य मौसमी फल", avoid: [{ month: "bhadon", hi: "दही", latin: "dahi", food: true }, { month: "kwar", hi: "करेला", latin: "karela", food: true }] },
  { month: 10, hinduMonths: [{ hi: "क्वार", latin: "kwar" }, { hi: "कार्तिक", latin: "kartik" }], ritu: ["sharad", "hemant"], rituLabel: "शरद से हेमंत", focus: "मौसम के अनुसार भोजन और पानी की मात्रा संतुलित रखें।", bestFoods: "चावल, मूँग दाल, मौसमी सब्जियाँ, ताजे फल", avoid: [{ month: "kwar", hi: "करेला", latin: "karela", food: true }, { month: "kartik", hi: "मट्ठा", latin: "mattha", food: true }] },
  { month: 11, hinduMonths: [{ hi: "कार्तिक", latin: "kartik" }, { hi: "अगहन", latin: "agahan" }], ritu: ["hemant"], rituLabel: "हेमंत की ओर", focus: "ठंडक बढ़ने पर गर्म और विविध आहार चुनें।", bestFoods: "गेहूँ, जौ, बाजरा, रागी, ओट्स, मूँग-मसूर, मौसमी सब्जियाँ, सेब, अनार, अमरूद", avoid: [{ month: "kartik", hi: "मट्ठा", latin: "mattha", food: true }, { month: "agahan", hi: "जीरा", latin: "jeera", food: true }] },
  { month: 12, hinduMonths: [{ hi: "अगहन", latin: "agahan" }, { hi: "पौष", latin: "paush" }], ritu: ["hemant", "shishir"], rituLabel: "हेमंत से शिशिर", focus: "ठंड में पर्याप्त पोषण तथा संतुलित वसा लें।", bestFoods: "बाजरा, गेहूँ, दालें, तिल, थोड़ा घी, मेवे, पकी सब्जियाँ", avoid: [{ month: "agahan", hi: "जीरा", latin: "jeera", food: true }, { month: "paush", hi: "धनिया", latin: "dhaniya", food: true }] },
]

const ym = (d: Date) => ({ y: d.getUTCFullYear(), m: d.getUTCMonth() + 1 })

/**
 * Calendar months that start within `aheadDays` of `now` (and the current one), for content planning.
 * Only the calendar's own year is used for dated planning; other years return nothing (said in the note).
 */
export function upcomingMonths(now: Date, aheadDays = 75): { months: Array<CalendarMonth & { from: string; to: string }>; note: string | null } {
  const until = new Date(now.getTime() + aheadDays * 864e5)
  const out: Array<CalendarMonth & { from: string; to: string }> = []
  for (const m of MONTHS) {
    const from = new Date(Date.UTC(CALENDAR.year, m.month - 1, 1))
    const to = new Date(Date.UTC(CALENDAR.year, m.month, 0))
    if (to >= new Date(Date.UTC(ym(now).y, ym(now).m - 1, 1)) && from <= until) out.push({ ...m, from: from.toISOString().slice(0, 10), to: to.toISOString().slice(0, 10) })
  }
  const note = out.length ? null : `The seasonal calendar covers ${CALENDAR.year}; no calendar month falls in the next ${aheadDays} days.`
  return { months: out, note }
}

/** The calendar's season for a date (by Gregorian month; approximate, as the calendar itself says). */
export function seasonOf(date: string): { label: string; ritu: Ritu[] } {
  const m = MONTHS[Number(date.slice(5, 7)) - 1]
  return { label: m.ritu.map((r) => RITU[r].en).join(" → "), ritu: m.ritu }
}

/** Search-style phrases a person might plan content for in that month. Rule-made from the calendar; never observed demand. */
export function seasonalPhrases(m: CalendarMonth): Array<{ phrase: string; language: "en" | "hi" | "hinglish"; basis: string }> {
  const out: Array<{ phrase: string; language: "en" | "hi" | "hinglish"; basis: string }> = []
  const main = m.ritu[m.ritu.length - 1]
  out.push({ phrase: `${RITU[main].en.toLowerCase()} ritucharya`, language: "en", basis: `season: ${m.rituLabel}` })
  out.push({ phrase: `ayurvedic diet for ${RITU[main].season}`, language: "en", basis: `season: ${m.rituLabel}` })
  for (const a of m.avoid) {
    const hm = m.hinduMonths.find((h) => h.latin === a.month)!
    out.push({ phrase: `${a.month} me kya nahi khana chahiye`, language: "hinglish", basis: `${hm.hi}: traditional avoidance — ${a.hi}` })
    out.push({ phrase: `${hm.hi} में क्या नहीं खाना चाहिए`, language: "hi", basis: `${hm.hi}: traditional avoidance — ${a.hi}` })
    if (a.food) out.push({ phrase: `${a.month} me ${a.latin} kyu nahi khate`, language: "hinglish", basis: `${hm.hi}: traditional avoidance — ${a.hi}` })
  }
  return out
}
