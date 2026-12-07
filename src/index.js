const express = require("express")
const { GracefulShutdownServer } = require("medusa-core-utils")

const loaders = require("@medusajs/medusa/dist/loaders/index").default

/**
 * The event bus's BullMQ (5.7) arms a watchdog on every blocking read: if no reply has been handled
 * a second after the read's timeout, it disconnects and calls connect() again, with no catch. When
 * the event loop is busy for a few seconds the watchdog fires late, ioredis is already reconnecting,
 * connect() rejects with "Redis is already connecting/connected", and Node exits on the unhandled
 * rejection — taking the shop, OPS and every in-flight request down with it (7 Dec 2026, three
 * times). That one rejection is harmless: the connection is already on its way back. It is logged
 * and ignored. Every other unhandled rejection still ends the process exactly as before.
 */
process.on("unhandledRejection", (reason) => {
  if (reason instanceof Error && reason.message === "Redis is already connecting/connected") {
    console.warn(`[redis] ignored a duplicate reconnect (BullMQ watchdog); the connection is already reconnecting. ${String(reason.stack ?? "").split("\n").slice(1, 4).join(" |")}`)
    return
  }
  throw reason
})

;(async() => {
  async function start() {
    const app = express()
    const directory = process.cwd()

    try {
      const { container } = await loaders({
        directory,
        expressApp: app
      })
      const configModule = container.resolve("configModule")
      const port = process.env.PORT ?? configModule.projectConfig.port ?? 9001

      const server = GracefulShutdownServer.create(
        app.listen(port, (err) => {
          if (err) {
            return
          }
          console.log(`Server is ready on port: ${port}`)
        })
      )

      // Handle graceful shutdown
      const gracefulShutDown = () => {
        server
          .shutdown()
          .then(() => {
            console.info("Gracefully stopping the server.")
            process.exit(0)
          })
          .catch((e) => {
            console.error("Error received when shutting down the server.", e)
            process.exit(1)
          })
      }
      process.on("SIGTERM", gracefulShutDown)
      process.on("SIGINT", gracefulShutDown)
    } catch (err) {
      console.error("Error starting server", err)
      process.exit(1)
    }
  }

  await start()
})()
