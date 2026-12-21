"use client"

import { useState } from "react"
import Image from "next/image"
import { motion } from "framer-motion"
import { ArrowRight, BookOpen, Github } from "lucide-react"
import { Button } from "@/components/ui/button"

const views = [
  { label: "Neighbors", file: "expansion", alt: "The selected class sits at the center of its expanded connections." },
  { label: "Symbols", file: "symbols", alt: "The most connected symbols appear first. Load the next group without losing your place." },
  { label: "Files", file: "files", alt: "Follow dependencies between files. Toggle Externals to include unresolved modules." },
]

export function HeroSection() {
  const [view, setView] = useState(views[0])

  return (
    <section id="product" className="px-4 pt-20 sm:pt-24 pb-12 sm:px-6 lg:pt-36">
      <div className="mx-auto max-w-6xl">
        <div className="grid items-center gap-9 lg:grid-cols-[4fr_5fr]">
          <div>
            <p className="mb-4 font-mono text-sm font-bold text-accent">Red Pushpin (formerly CodeGraph)</p>
            <motion.h1
              initial={{ opacity: 0, y: 18 }}
              animate={{ opacity: 1, y: 0 }}
              className="text-[clamp(2.25rem,12vw,3rem)] leading-[0.98] font-black tracking-[-0.055em] sm:text-6xl lg:text-7xl"
            >
              What changes <br />if I touch <span className="text-accent">this?</span>
            </motion.h1>
            <p className="mt-4 max-w-xl text-base leading-6 sm:text-lg text-muted-foreground">
              Trace callers, files that change together and the notes behind a decision.
            </p>
            <p className="mt-3 font-semibold">Local-first code graph for AI agents and developers.</p>

            <motion.div
              initial={{ opacity: 0, y: 18 }}
              animate={{ opacity: 1, y: 0 }}
              transition={{ delay: 0.24 }}
              className="mt-5 flex flex-wrap gap-2 sm:gap-3"
            >
              <Button size="lg" className="h-11 bg-accent px-7 text-accent-foreground hover:bg-accent/90" asChild>
                <a href="https://github.com/Phoenixrr2113/codebase-graph" target="_blank" rel="noopener noreferrer">
                  <Github className="hidden size-4 sm:block" aria-hidden="true" />
                  View source
                  <ArrowRight className="hidden size-4 sm:block" aria-hidden="true" />
                </a>
              </Button>
              <Button size="lg" variant="outline" className="h-11 px-7" asChild>
                <a href="https://github.com/Phoenixrr2113/codebase-graph#dashboard-first-in-a-browser" target="_blank" rel="noopener noreferrer">
                  <BookOpen className="hidden size-4 sm:block" aria-hidden="true" />
                  Read setup
                </a>
              </Button>
            </motion.div>
          </div>
          <figure className="relative min-w-0 border border-border bg-card p-2 shadow-[6px_6px_0_var(--accent)] sm:p-4">
            <svg viewBox="0 0 300 40" aria-hidden="true" className="absolute -top-6 left-0 h-12 w-full text-accent" fill="none">
              <motion.path d="M8 34 144 10 292 30" stroke="currentColor" strokeWidth="2"
                initial={{ pathLength: 0 }} animate={{ pathLength: 1 }} transition={{ duration: 0.7 }} />
              <circle cx="144" cy="10" r="8" fill="currentColor" stroke="var(--background)" strokeWidth="2" />
            </svg>
            <motion.div key={view.file} initial={{ opacity: 0, x: 12 }} animate={{ opacity: 1, x: 0 }}>
              <a href={`/captures/explorer-${view.file}.jpg`} className="block cursor-zoom-in"
                aria-label={`Open full-size ${view.label} screenshot`}>
                <Image src={`/captures/explorer-${view.file}.jpg`} alt={view.alt}
                  width={1800} height={1100} priority
                  className="aspect-[1.8] w-full border border-border object-cover sm:aspect-auto" />
              </a>
            </motion.div>
            <figcaption className="mt-2">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <span className="hidden font-mono text-xs font-semibold uppercase sm:inline">Graph Explorer</span>
                <div role="group" aria-label="Explorer screenshots" className="flex flex-wrap">
                  {views.map((item) => (
                    <button key={item.file} type="button" onClick={() => setView(item)}
                      aria-pressed={view === item}
                      className="min-h-11 px-2 text-sm font-semibold hover:underline aria-pressed:bg-accent aria-pressed:text-accent-foreground sm:px-3">
                      {item.label}
                    </button>
                  ))}
                </div>
              </div>
              <p aria-live="polite" className="mt-2 min-h-10 text-sm leading-5 text-muted-foreground">{view.alt}</p>
            </figcaption>
          </figure>
        </div>

        <aside className="mt-12 grid gap-4 border-y border-border py-6 text-sm leading-6 wrap-anywhere md:grid-cols-[4fr_5fr] md:gap-9" aria-label="Package publication status">
          <div>
            <p className="font-mono font-bold text-accent">Available on npm</p>
            <p><code>@agntk/codegraph-mcp@0.1.0</code></p>
            <p className="text-muted-foreground">5 tool groups, 25 actions, 768 local embedding dimensions.</p>
          </div>
          <dl className="grid content-center gap-y-2 sm:grid-cols-[7rem_1fr]">
            <dt className="font-bold">MCP server</dt>
            <dd><code>npx -y @agntk/codegraph-mcp</code></dd>
            <dt className="font-bold">Dashboard</dt>
            <dd><code>npx -y -p @agntk/codegraph-mcp codegraph-dashboard</code></dd>
          </dl>
        </aside>
      </div>
    </section>
  )
}
