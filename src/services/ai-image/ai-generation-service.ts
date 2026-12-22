/**
 * AI Generation Service — The Orchestrator
 *
 * This is the main entry point for generating cake designs.
 * It coordinates all steps:
 *
 *   1. Build optimized prompt
 *   2. Call AI provider
 *   3. Upload images to S3
 *   4. Extract tags
 *   5. Persist to database (ai_studio schema)
 *   6. Return results
 *
 * This service does NOT handle:
 *   - Authentication (API route handles that)
 *   - Rate limiting (separate service, called before this)
 *   - Credit checking/deduction (separate service, called before/after this)
 *
 * It focuses purely on: prompt → images → storage → response
 */

import crypto from "crypto"
import { GenerationRequest, GenerationResult, DesignOutput, GenerateOptions } from "./types"
import { getImageProvider, getProviderConfig } from "./provider-factory"
import { buildCakePrompt, generateDesignTitle, generateDesignDescription } from "./prompt-builder"
import { uploadGeneratedImages, UploadedImage } from "./s3-uploader"
import { extractTags } from "./tag-extractor"
import { getAiStudioDbPool } from "./db"
import { generateHoroscopeQuote } from "./horoscope-quote"
import { elaborateCakeDesign } from "./cake-design-elaborator"
import { analyzeReferenceImage, markUploadUsed } from "./reference-image-service"

/** Generate a UUID v4 using Node.js built-in crypto */
function uuidv4(): string {
  return crypto.randomUUID()
}

// ─── Main Generation Function ────────────────────────────────────────────────

/**
 * Generates cake design images from a user request.
 *
 * @param request - The generation request (prompt, style, occasion, etc.)
 * @returns GenerationResult with designs and metadata
 * @throws Error if generation fails at any critical step
 */
/** Hard cap on images per generation, whatever the request or AI_IMAGE_COUNT says. */
export const MAX_IMAGES_PER_GENERATION = 4

/** Thrown when the locked allowance check finds nothing left. The route answers 403. */
export class AllowanceExhaustedError extends Error {
  constructor() {
    super("NO_GENERATIONS_LEFT")
    this.name = "AllowanceExhaustedError"
  }
}

export async function generateCakeDesigns(
  request: GenerationRequest,
  opts: {
    /**
     * Writes the generation row only if the allowance still has room, under a per-customer lock
     * (see reserveGeneration). Returns false when nothing is left. Without it the row is written
     * directly, as before, for callers that do their own metering.
     */
    reserve?: (insert: (client: { query: Function }) => Promise<void>) => Promise<boolean>
  } = {}
): Promise<GenerationResult> {
  const db = getAiStudioDbPool()
  const providerOverride = { provider: request.imageProvider, model: request.imageModel }
  const config = getProviderConfig(providerOverride)
  const generationId = uuidv4()
  const startTime = Date.now()

  // ── Step 1: Create generation record (status: pending) ─────────────────────
  const insertGeneration = (client: { query: Function }) => client.query(
    `INSERT INTO ai_studio.generations
      (id, customer_id, prompt, style, occasion, flavor, zodiac_sign, zodiac_suggestion, provider, provider_model, status, created_at)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, 'pending', NOW())`,
    [
      generationId,
      request.customerId,
      request.prompt,
      request.style,
      request.occasion || null,
      request.flavor || null,
      request.zodiacInfluence?.sign || null,
      request.zodiacInfluence?.suggestion || null,
      config.provider,
      config.model,
    ]
  ).then(() => undefined)

  if (opts.reserve) {
    if (!(await opts.reserve(insertGeneration))) throw new AllowanceExhaustedError()
  } else {
    await insertGeneration(db)
  }

  try {
    // ── Step 2: Update status to processing ────────────────────────────────────
    await db.query(
      `UPDATE ai_studio.generations SET status = 'processing', started_at = NOW() WHERE id = $1`,
      [generationId]
    )

    // ── Step 3: Elaborate the design ────────────────────────────────────────────
    // Kick off the horoscope quote and (if present) reference-image analysis
    // immediately — neither depends on the other, so they run concurrently.
    // Elaboration DOES depend on the reference-image description (it's fed
    // in as context), so it has to wait for that one specifically; the
    // horoscope quote is awaited separately, after, since it never blocks
    // anything else and must never block or fail generation either.
    const horoscopePromise = generateHoroscopeQuote({
      sign: request.zodiacInfluence?.sign,
      age: request.age,
      occasion: request.occasion,
      style: request.style,
      prompt: request.prompt,
    }).catch((err) => {
      console.error("[AI Generation] Horoscope quote failed, continuing without it:", err)
      return null
    })

    const referenceImageDescription = request.referenceUploadId
      ? await analyzeReferenceImage({
          uploadId: request.referenceUploadId,
          customerId: request.customerId,
        })
      : null

    if (referenceImageDescription) {
      console.log(`[AI Generation] Reference image description for ${generationId}:\n${referenceImageDescription}`)
    }

    // Understanding stage: raw prompt + context (+ reference image
    // description, if any) → structured CakeDesignSpecification. See
    // cake-design-elaborator.ts. Falls back to a minimal spec built from the
    // raw fields on any failure, so this never blocks generation.
    const designSpec = await elaborateCakeDesign({
      prompt: request.prompt,
      occasion: request.occasion,
      style: request.style,
      flavor: request.flavor,
      age: request.age,
      zodiacSign: request.zodiacInfluence?.sign,
      zodiacSuggestion: request.zodiacInfluence?.suggestion,
      tiers: request.tiers,
      shape: request.shape,
      weight: request.weight,
      cakeMessage: request.cakeMessage,
      referenceImageDescription: referenceImageDescription || undefined,
    })

    const horoscopeQuote = await horoscopePromise

    console.log(`[AI Generation] Design specification for ${generationId}:\n${JSON.stringify(designSpec, null, 2)}`)

    // ── Step 4: Compile the final prompt (deterministic — no LLM here) and
    // call the AI provider ──────────────────────────────────────────────────
    const fullPrompt = buildCakePrompt(request, designSpec)
    console.log(`[AI Generation] Full prompt for ${generationId}:\n${fullPrompt}`)

    // Persist the specification + compiled prompt now, so a generation is
    // reproducible/debuggable from the DB even if the provider call below fails.
    await db.query(
      `UPDATE ai_studio.generations
       SET structured_specification = $2, compiled_prompt = $3
       WHERE id = $1`,
      [generationId, JSON.stringify(designSpec), fullPrompt]
    ).catch((err) => {
      console.error("[AI Generation] Failed to persist structured specification:", err)
    })

    const provider = getImageProvider(providerOverride)
    const imageCount = Math.min(
      MAX_IMAGES_PER_GENERATION,
      Math.max(1, Math.floor(request.imageCount || config.imageCount || 1))
    )

    const options: GenerateOptions = {
      imageCount,
      width: config.width,
      height: config.height,
      quality: config.quality,
      aspectRatio: "1:1",
    }

    const generatedImages = await provider.generate(fullPrompt, options)

    if (generatedImages.length === 0) {
      throw new Error("Provider returned zero images")
    }

    // ── Step 5: Upload images to S3 ────────────────────────────────────────────
    const uploadedImages = await uploadGeneratedImages(generatedImages, generationId)

    // ── Step 6: Extract tags ───────────────────────────────────────────────────
    const tags = extractTags(request)

    // ── Step 7: Save cake_designs records ──────────────────────────────────────
    const designs: DesignOutput[] = []

    for (const uploaded of uploadedImages) {
      const designId = uuidv4()
      const title = generateDesignTitle(request, uploaded.index)
      const description = generateDesignDescription(request, uploaded.index)

      await db.query(
        // weight/tiers/shape are stored alongside style/occasion/flavor because they're what the
        // image actually depicts — a three tier heart cake looks nothing like a 0.5 kg round one, and
        // the prompt above already bakes them in. Without them a design can be adopted later and
        // priced as something it visibly isn't. See migration 1723300000000.
        // is_public comes from the customer's own choice, made before generating (22 Dec 2026). The
        // Studio tells them a shared design, including any name or message in the picture, is public
        // and may appear in search engines; only an explicit tick publishes. Until then designs were
        // public by default. Customers can still change it per design via
        // /store/ai-studio/designs/:id/visibility, and the team can hide any design in OPS.
        //
        // The column default stays false: an INSERT that forgets this fails closed.
        `INSERT INTO ai_studio.cake_designs
          (id, generation_id, customer_id, image_url, s3_key, image_index,
           prompt, compiled_prompt, style, occasion, flavor, zodiac_sign,
           provider, provider_model, tags, weight, tiers, shape, is_public, status, created_at, updated_at)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, $16, $17, $18, $19, 'active', NOW(), NOW())`,
        [
          designId,
          generationId,
          request.customerId,
          uploaded.url,
          uploaded.key,
          uploaded.index,
          request.prompt,
          fullPrompt,
          request.style,
          request.occasion || null,
          request.flavor || null,
          request.zodiacInfluence?.sign || null,
          config.provider,
          config.model,
          tags,
          request.weight || null,
          request.tiers || null,
          request.shape || null,
          request.shareToGallery === true,
        ]
      )

      designs.push({
        id: designId,
        imageUrl: uploaded.url,
        title,
        description,
        style: request.style,
        compiledPrompt: fullPrompt,
        isPublic: request.shareToGallery === true,
      })
    }

    // ── Step 8: Update generation record (status: completed) ───────────────────
    const durationMs = Date.now() - startTime

    await db.query(
      `UPDATE ai_studio.generations
       SET status = 'completed',
           image_count = $2,
           completed_at = NOW(),
           duration_ms = $3
       WHERE id = $1`,
      [generationId, designs.length, durationMs]
    )

    console.log(
      `[AI Generation] Completed: ${generationId} | ${designs.length} images | ${durationMs}ms | provider: ${config.provider}/${config.model}`
    )

    if (request.referenceUploadId) {
      await markUploadUsed(request.referenceUploadId, generationId)
    }

    // ── Step 9: Return result ──────────────────────────────────────────────────
    return {
      generationId,
      designs,
      creditsRemaining: -1, // Will be set by the credits service (caller)
      horoscopeQuote: horoscopeQuote || undefined,
    }
  } catch (error) {
    // ── Handle failure ─────────────────────────────────────────────────────────
    const durationMs = Date.now() - startTime
    const errorMessage = error instanceof Error ? error.message : "Unknown error"

    await db.query(
      `UPDATE ai_studio.generations
       SET status = 'failed',
           failed_reason = $2,
           completed_at = NOW(),
           duration_ms = $3
       WHERE id = $1`,
      [generationId, errorMessage, durationMs]
    ).catch((dbErr) => {
      console.error("[AI Generation] Failed to update generation status:", dbErr)
    })

    console.error(
      `[AI Generation] Failed: ${generationId} | ${durationMs}ms | error: ${errorMessage}`
    )

    throw error
  }
}
