import { packShot } from "../variant-image"

const base = "https://pranajiva-innovations.s3.eu-north-1.amazonaws.com/products/herbal-body-ubtan/"
const images = ["jar-100g-angle.png", "jar-100g-lifestyle.png", "refill-250g-front.png", "jar-and-refill.png"].map((f) => base + f)

describe("packShot", () => {
  it("picks the refill pouch photo for the 250 g refill, never the jar", () => {
    expect(packShot(images, "250 g Refill")).toBe(base + "refill-250g-front.png")
  })
  it("picks a jar photo for the 100 g jar", () => {
    expect(packShot(images, "100 g Jar")).toBe(base + "jar-100g-angle.png")
  })
  it("never uses a shot of several packs, and gives null (keep the thumbnail) when nothing matches", () => {
    expect(packShot([base + "jar-and-refill.png"], "250 g Refill")).toBeNull()
    expect(packShot(images, "Default")).toBeNull()
    expect(packShot(images, "500 g")).toBeNull()
    expect(packShot([], "250 g Refill")).toBeNull()
  })
})
