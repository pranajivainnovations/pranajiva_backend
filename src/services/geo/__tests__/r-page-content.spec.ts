import { EXCERPT_CHARS, parsePage } from "../../seo/parse"

/** Suite R — Sprint 3C: headings, main-content excerpt and content hash from the existing crawl's parser. */

const page = (body: string) => `<!doctype html><html><head><title>T</title></head><body>
<header><nav><a href="/">Home</a> <a href="/shop">Shop</a></nav></header>
<main>${body}</main>
<footer>© PranaJiva · Privacy · Terms</footer><script>window.x = "not text"</script></body></html>`

it("keeps h1–h3 headings and the main text, without navigation, footer or scripts", () => {
  const p = parsePage(page(`<h1>Shikakai &amp; Reetha Hair Wash</h1><p>A traditional <b>herbal</b> cleanser.</p><h2>How to use</h2><p>Mix with water.</p><h4>Not kept</h4>`))
  expect(p.headings).toEqual(["Shikakai & Reetha Hair Wash", "How to use"])
  expect(p.excerpt).toBe("Shikakai & Reetha Hair Wash\nA traditional herbal cleanser.\nHow to use\nMix with water.\nNot kept")
  expect(p.excerpt).not.toMatch(/Home|Privacy|not text/)
})

it("the hash changes with the content, not with whitespace or the page's chrome", () => {
  const a = parsePage(page("<p>Amla and ginger tea.</p>"))
  const b = parsePage(page("<p>Amla   and\n ginger tea.</p>").replace("Shop", "Store"))
  const c = parsePage(page("<p>Amla, ginger and tulsi tea.</p>"))
  expect(a.contentSha256).toMatch(/^[0-9a-f]{64}$/)
  expect(b.contentSha256).toBe(a.contentSha256)
  expect(c.contentSha256).not.toBe(a.contentSha256)
})

it("bounded: at most 40 headings and 3,000 characters", () => {
  const p = parsePage(page(Array.from({ length: 60 }, (_, i) => `<h2>Heading ${i}</h2><p>${"word ".repeat(40)}</p>`).join("")))
  expect(p.headings).toHaveLength(40)
  expect(p.excerpt.length).toBe(EXCERPT_CHARS)
})
