import { discoverInSentences, discoverNames, findEntity, isNameLike, suggestKind } from "../intel/entities"
import { generateOpportunities, matchPages, pageType, type OppAnswer, type OppCitation, type OppPage } from "../intel/opportunities"
import { brandForHost, isNavigation, suggestLabel } from "../intel/sources"

/**
 * Suite K — rules-v2 and opps-v2. Every case below is a failure found by validating rules-v1 and
 * opps-v1 against the 50 stored baseline answers on 2–3 December 2026 (excerpts shortened, wording
 * and layout as the engines wrote them). Pure rules: no database, no provider.
 */

const names = (text: string, known: string[] = []) => {
  const listed = discoverNames(text, known)
  return [...listed.map((d) => d.name), ...discoverInSentences(text, [...known, ...listed.map((d) => d.name)]).map((d) => d.name)]
}

/* Gemini, PJ-12: brands as numbered headings, attributes as label bullets under each. */
const GEMINI_HEADINGS = [
  "Several popular and trusted brands offer herbal products priced under ₹500.",
  "",
  "### 1. Khadi Natural",
  "* **Overview:** One of India’s most widely available budget-friendly herbal brands.",
  "* **What you get under ₹500:** Herbal shampoos, handmade glycerin soaps, face washes.",
  "",
  "### 2. Himalaya Wellness",
  "* **Overview:** A household name combining modern science with Ayurveda. Himalaya offers a massive range of herbal products.",
  "* **What they offer:** Neem face washes, purifying scrubs.",
  "",
  "### 4. Kama Ayurveda (Travel Sizes & Minis)",
  "* **Why it’s worth exploring:** Miniature rose water bottles.",
].join("\n")

/* Gemini, PJ-22: category headings whose label bullets ARE names, then an advice heading. */
const GEMINI_CATEGORIES = [
  "### 1. Specialized Corporate Wellness Agencies",
  "* **Sarveda:** Offers curated corporate wellness programs incorporating Ayurveda, sound healing, and yoga.",
  "* **The Veda Lab (WorkWell):** Provides science-backed, Ayurveda-inspired corporate workshops.",
  "",
  "### 2. Dedicated Ayurvedic Clinics and Hospitals",
  "* **Apollo AyurVAID:** Offers structured corporate wellness programs.",
  "* **Regional Centers (e.g., The Ayurveda Health, Jivita Ayurveda):** Many regional clinics provide office workshops.",
  "",
  "### 3. Formats HR Teams Can Request",
  "* **On-Site Workshops & Lunch-and-Learns:** Educational seminars led by Ayurvedic doctors.",
  "* **Desk-Friendly Wellness Practices:** Simple routines like breathing exercises.",
].join("\n")

describe("rules-v2 discovery: what the baseline answers taught", () => {
  it("numbered headings are names; the label bullets under a brand are its attributes, not brands", () => {
    const n = names(GEMINI_HEADINGS)
    expect(n).toEqual(expect.arrayContaining(["Khadi Natural", "Himalaya Wellness", "Kama Ayurveda"]))
    for (const bad of ["Overview", "What you get under ₹500", "What they offer", "Why it", "Ayurveda. Himalaya", "Himalaya"]) expect(n).not.toContain(bad)
    const h = discoverNames(GEMINI_HEADINGS, []).find((d) => d.name === "Himalaya Wellness")!
    expect(h.rank).toBe(2)
    expect(h.quote).toMatch(/Himalaya Wellness — \*\*Overview:\*\* A household name/)
  })

  it("a heading is a list item for known names too: recommended, with its written rank", () => {
    expect(findEntity(GEMINI_HEADINGS, ["Khadi Natural"], [], [])).toMatchObject({ kind: "recommended", rank: 1 })
  })

  it("a category heading's bullets name brands; an advice heading's bullets and generic labels do not", () => {
    const n = names(GEMINI_CATEGORIES)
    expect(n).toEqual(expect.arrayContaining(["Sarveda", "The Veda Lab", "Apollo AyurVAID"]))
    for (const bad of ["Regional Centers", "On-Site Workshops & Lunch-and-Learns", "Desk-Friendly Wellness Practices", "Specialized Corporate Wellness Agencies", "Formats HR Teams Can Request"])
      expect(n).not.toContain(bad)
  })

  it("buying tips and comparisons are not brands", () => {
    const tips = [
      "### Tips for Choosing:",
      "* **Cured vs. Uncured:** Traditional Ayurveda recommends cured sesame oil.",
      "* **Black vs. White Sesame:** Black sesame oil is often considered more therapeutic.",
      "",
      "* **Check the Ingredients:** Ensure the product is 100% pure beetroot powder.",
      "* **Look Beyond the Label:** The term Ayurvedic is widely used.",
      '* **Avoid "Proprietary Blends":** Shady brands hide behind such terms.',
      "* Rather than modern percentage breakdowns (e.g., 5% Turmeric), their labels list herbs.",
    ].join("\n")
    expect(names(tips)).toEqual([])
  })

  it("a product-type heading is a category: the brands under it are found", () => {
    const t = [
      "### 1. Traditional Liquid Herbal Shampoos",
      "* **Dhathri:** Another heritage-inspired brand from South India.",
      "### 3. Eco-Friendly Herbal Shampoo Bars",
      "* **Earth Rhythm:** Known for zero-waste personal care.",
      "* **Rustic Art:** Offers organic, water-efficient shampoo bars.",
    ].join("\n")
    expect(names(t)).toEqual(["Dhathri", "Earth Rhythm", "Rustic Art"])
  })

  it("OpenAI link cards give the brand without link residue, even with a stray leading space", () => {
    const t = [
      "[Bestseller Face, Body, Hair Combo: Charcoal Face Wash",
      "– Ayouthveda](https://www.ayouthveda.com/products/combo?utm_source=openai)",
      "[Lavana Beauty",
      " – Lavana Wild Beauty](https://lavanawild.com/?utm_source=openai)",
    ].join("\n")
    expect(names(t)).toEqual(["Ayouthveda", "Lavana Wild Beauty"])
  })

  it("joined names split only when every part is a name; a generic tail keeps one name", () => {
    expect(names("* **Neev & Earthy Sapo:** Popular artisan brands.")).toEqual(["Neev", "Earthy Sapo"])
    expect(names("* **Amazon & eBay:** You will find herbal brands.")).toEqual(["Amazon", "eBay"])
    expect(names("* **Sat Nam / Seyfried:** European-based distributors.")).toEqual(["Sat Nam", "Seyfried"])
    expect(names("* **BOT Cosmetic & Wellness:** Single-ingredient oils.")).toEqual(["BOT Cosmetic & Wellness"])
    expect(names("* **Asian & Indian Grocery Stores:** Local markets.")).toEqual([])
    expect(names("* **Modern D-Ayurveda / Fusion Brands:** Newer indie brands.")).toEqual([])
    expect(names("* **Roots & Herbs:** Hair powders.", ["Roots & Herbs"])).toEqual([])
  })

  it("names never cross a sentence end; systems of medicine are not brands; a short form of a known name is that name", () => {
    expect(names("A household name combining modern science with Ayurveda. Himalaya offers a massive range.")).toEqual(["Himalaya"])
    expect(names("Siddha offers a range of herbal skin and hair care solutions.")).toEqual([])
    expect(names("If you prefer convenience, brands like Mamaearth and WOW offer ready-to-use packs.", ["WOW Skin Science"])).toEqual(["Mamaearth"])
  })

  it("a possessive keeps a name that continues in capitals, and cuts a product description", () => {
    expect(names("* **Guleria’s Ayurveda Mentorship:** Executive coaching.")).toEqual(["Guleria’s Ayurveda Mentorship"])
    expect(names("1. **Forest Essentials' Bhringraj oil** – premium.")).toEqual(["Forest Essentials"])
  })

  it("isNameLike rejects instructions, attribute labels and categories", () => {
    for (const ok of ["Kama Ayurveda", "The Body Chakra", "eBay", "WOW Skin Science", "House of Veda"]) expect(isNameLike(ok)).toBe(true)
    for (const bad of ["Check Brand Transparency Pages", "Understand Your Dosha/Skin Type", "Overview", "Food Grade vs. Cosmetic Grade", "Brands Using Standardization", "The Routine Focus"])
      expect(isNameLike(bad)).toBe(false)
  })

  it("each discovered name carries a suggested kind: brand, marketplace, service or publisher", () => {
    expect(suggestKind("Kama Ayurveda", "* **Kama Ayurveda:** A luxury Ayurvedic brand famous for its hair cleanser.")).toBe("direct")
    expect(suggestKind("Sarveda", "* **Sarveda:** Offers curated corporate wellness programs.")).toBe("service")
    expect(suggestKind("Amazon", "* **Amazon & eBay:** You will find herbal brands.")).toBe("marketplace")
    expect(suggestKind("Ecco Verde Sverige", "* **Ecco Verde Sverige:** An online beauty retailer that stocks Ayurvedic oils.")).toBe("marketplace")
    expect(suggestKind("Kerala Ayurveda Academy", null)).toBe("service")
    expect(suggestKind("Somebody", "* **Somebody**")).toBeNull()
  })
})

/* ── opps-v2: pages ─────────────────────────────────────────────────────────────────────────── */

const P = (path: string, title: string, description: string | null = null): OppPage => ({ url: `https://pranajiva.in${path}`, status: 200, title, description, robots: null, inSitemap: true, words: 400 })
const SITE: OppPage[] = [
  P("/privacy-policy", "Privacy Policy | PranaJiva", "How we handle your personal information"),
  P("/contact", "Contact us | PranaJiva", "Corporate gifting and wholesale enquiries"),
  P("/corporate-gifting", "Corporate gifting — Ayurvedic hampers from ₹699 | PranaJiva"),
  P("/corporate-wellness", "Corporate Ayurveda workshops — Delhi NCR & online | PranaJiva"),
  P("/shop", "Shop All Products | PranaJiva", "Bath and ritual products"),
  P("/rituals", "Ayurvedic rituals — how to use them at home | PranaJiva", "Bath ritual, reetha and shikakai"),
  P("/rituals/abhyanga-snan", "Abhyanga Snan: the Ayurvedic oil-massage bath | PranaJiva"),
  P("/ingredients", "Ayurvedic ingredients: shikakai, reetha, amla, neem | PranaJiva"),
  P("/ingredients/neem", "Neem in skin and hair care: uses and cautions | PranaJiva"),
  P("/shop/herbal-hair-cleanse-powder", "PranaJiva Herbal Hair Cleanse Powder"),
  /* As on the real site, "powder" is a common word: several pages carry it. */
  P("/categories/ayurveda", "Ayurvedic Herbal Powders — Pure Single-Herb Powders | PranaJiva"),
  P("/shop/beetroot-face-pack", "PranaJiva Beetroot Face Pack", "Beetroot face pack powder"),
  P("/knowledge/lemongrass-ginger-herbal-tea", "Lemongrass & Ginger Tea — Recipe", "Exact ingredient amounts"),
  P("/period-tracker", "Free Period, PCOD & Menopause Tracker | PranaJiva"),
]

describe("opps-v2 page relevance", () => {
  it("page types come from the address; policies, contact and tools are utility", () => {
    expect(pageType("https://pranajiva.in/privacy-policy").type).toBe("utility")
    expect(pageType("https://pranajiva.in/contact").type).toBe("utility")
    expect(pageType("https://pranajiva.in/period-tracker").type).toBe("tool")
    expect(pageType("https://pranajiva.in/shop/herbal-body-ubtan").type).toBe("product")
    expect(pageType("https://pranajiva.in/shop")).toEqual({ type: "catalogue", hub: true })
    expect(pageType("https://pranajiva.in/knowledge/topic/daily-routine").type).toBe("topic")
  })

  it("PJ-24: a policy page never qualifies, even on the question's only word", () => {
    const m = matchPages("Which emerging Indian Ayurvedic personal care brands are worth exploring?", SITE, "competitor")
    expect([...m.strong, ...m.partial].map((p) => p.url)).not.toContain("https://pranajiva.in/privacy-policy")
    expect(m.strong).toEqual([])
  })

  it("PJ-23: the corporate gifting page beats the contact page that mentions gifting", () => {
    const m = matchPages("Which Indian brands offer Ayurvedic corporate gifting?", SITE, "corporate")
    expect(m.strong[0].url).toBe("https://pranajiva.in/corporate-gifting")
    expect(m.strong[0]).toMatchObject({ pageType: "corporate", confidence: 1 })
  })

  it("PJ-18: the specific ritual page beats the shop and the rituals hub", () => {
    expect(matchPages("How can I create a traditional Ayurvedic bath ritual at home?", SITE, "ritual").strong[0].url).toBe("https://pranajiva.in/rituals/abhyanga-snan")
  })

  it("PJ-15: a question word the site never uses costs a little, it does not hide the right page", () => {
    expect(matchPages("What are the traditional cosmetic uses of neem powder?", SITE, "ingredient").strong[0].url).toBe("https://pranajiva.in/ingredients/neem")
  })

  it("PJ-06: the site's own words count (shampoo ↔ hair cleanse)", () => {
    expect(matchPages("Which Indian brands offer herbal shampoo alternatives?", SITE, "product").strong[0].url).toBe("https://pranajiva.in/shop/herbal-hair-cleanse-powder")
  })

  it("PJ-11: below the confidence threshold the honest answer is a new page, not a tea recipe", () => {
    const m = matchPages("Which Ayurvedic brands disclose exact ingredient percentages?", SITE, "product")
    expect(m.strong).toEqual([])
    const o = generateOpportunities({ answers: [ans("r1", "PJ-11", "Which Ayurvedic brands disclose exact ingredient percentages?", "product")], citations: [], mentions: [], claims: [], pages: SITE, siteBase: "https://pranajiva.in" })
    expect(o[0]).toMatchObject({ targetKind: "new", targetUrl: null })
  })
})

/* ── opps-v2: authority, marketplaces, cohorts ─────────────────────────────────────────────── */

function ans(requestId: string, promptKey: string, promptText: string, category: string, provider = "openai API", mode = "api"): OppAnswer {
  return { requestId, runId: `run-${provider}`, provider, mode, promptKey, promptText, category, branded: false, entity: null, citesOwn: false, market: null, excerpt: `Answer ${requestId}` }
}
const cite = (requestId: string, url: string, label: OppCitation["label"], brand: string | null = null): OppCitation => ({ requestId, host: new URL(url).hostname.replace(/^www\./, ""), url, kind: "inline", title: null, label, brand })

describe("opps-v2 authority and cohorts", () => {
  const A = [
    ans("a1", "PJ-07", "Where can I buy reetha, shikakai and amla hair wash powder?", "product"),
    ans("a2", "PJ-09", "Where can I buy beetroot face pack powder?", "product"),
    ans("g1", "PJ-07", "Where can I buy reetha, shikakai and amla hair wash powder?", "product", "gemini API"),
    ans("g2", "PJ-21", "Which companies offer corporate Ayurveda workshops in India?", "corporate", "gemini API"),
  ]
  const C = [
    cite("a1", "https://naturenna.in/hair", "competitor", "Naturenna"),
    cite("g1", "https://naturenna.in/powder", "competitor", "Naturenna"),
    cite("a1", "https://www.nykaa.com/x", "marketplace"),
    cite("a2", "https://www.flipkart.com/y", "marketplace"),
    cite("g1", "https://www.nykaa.com/z", "marketplace"),
    cite("a1", "https://www.healthline.com/a", "editorial"),
    cite("g1", "https://www.healthline.com/b", "editorial"),
    cite("a1", "https://blog-one.in/a", "unknown"),
    cite("a2", "https://blog-one.in/b", "unknown"),
    cite("g2", "https://www.google.com/maps/search/Atmabodh+Wellness+Center", "unknown"),
    cite("a2", "https://www.google.com/maps/search/Jeevniya+Ayurveda", "unknown"),
  ]
  const out = generateOpportunities({ answers: A, citations: C, mentions: [], claims: [], pages: [], siteBase: "https://pranajiva.in" })
  const keys = out.map((o) => o.ruleKey)

  it("a brand's own website folds into the brand's task, never a 'source engines trust'", () => {
    expect(keys).toContain("authority:competitor:naturenna")
    expect(keys).not.toContain("authority:naturenna.in")
    expect(out.find((o) => o.ruleKey === "authority:competitor:naturenna")!.rationale).toMatch(/including citations of naturenna\.in/)
  })

  it("marketplaces are one channel decision, ranked", () => {
    const m = out.filter((o) => o.gapType === "commercial_availability")
    expect(m).toHaveLength(1)
    expect(m[0].ruleKey).toBe("marketplaces")
    expect(m[0].evidence.sources.map((s) => s.host)).toEqual(["nykaa.com", "flipkart.com"])
  })

  it("map and search links are navigation, not sources", () => {
    expect(isNavigation("https://www.google.com/maps/search/Atmabodh")).toBe(true)
    expect(isNavigation("https://maps.app.goo.gl/abc")).toBe(true)
    expect(isNavigation("https://www.healthline.com/maps-of-india")).toBe(false)
    expect(keys.some((k) => k.includes("google.com"))).toBe(false)
  })

  it("a website cited by both engines gets its own task; one engine's pair is grouped by category", () => {
    expect(keys).toContain("authority:healthline.com")
    expect(keys).not.toContain("authority:blog-one.in")
    const g = out.find((o) => o.ruleKey === "authority:sources:product")!
    expect(g.evidence.sources.map((s) => s.host)).toEqual(["blog-one.in"])
  })

  it("app captures are their own cohort: own keys, labelled, and every task says which cohort it is", () => {
    expect(out.every((o) => o.evidence.cohort === "api")).toBe(true)
    const app = generateOpportunities({ cohort: "app", answers: [ans("c1", "PJ-07", "Where can I buy reetha, shikakai and amla hair wash powder?", "product", "chatgpt app", "app")], citations: [], mentions: [], claims: [], pages: [], siteBase: "" })
    expect(app.every((o) => o.ruleKey.startsWith("app:") && o.title.startsWith("Consumer apps · ") && o.evidence.cohort === "app")).toBe(true)
  })

  it("a website is matched to a brand by its name (a hint) and labelled competitor; publishers are editorial", () => {
    expect(brandForHost("khadinatural.com", ["Khadi Natural", "Nat Habit"])).toBe("Khadi Natural")
    expect(brandForHost("biphaayurveda.com", ["Bipha Ayurveda", "Bipha"])).toBe("Bipha Ayurveda")
    expect(brandForHost("healthline.com", ["Khadi Natural"])).toBeNull()
    expect(suggestLabel("thenvanam.com", ["pranajiva.in"], [], ["Thenvanam"])).toBe("competitor")
    expect(suggestLabel("www.vogue.in", ["pranajiva.in"], [], [])).toBe("editorial")
    expect(suggestLabel("ebay.com", ["pranajiva.in"], [], ["Ebay Herbals"])).toBe("marketplace")
  })
})
