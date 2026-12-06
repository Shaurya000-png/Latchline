# Latchline Design System (`DESIGN.md`)

**Brand Identity:** Latchline — *Workflows that survive failure.*

**Design Personality:** Calm, precise, premium, approachable, technical without being intimidating, operationally clear.

**Reference Direction:** Linear (restraint & hierarchy), Trigger.dev (workflow-oriented operational UI), Temporal UI (execution history clarity), Better Design (token & geometry discipline), Impeccable (anti-slop craft).

---

## 1. Color Tokens

All foreground/background pairs are verified for WCAG AA+ (most AAA) contrast.

| Token | Value | Role |
|---|---|---|
| `--bg-canvas` | `#0F1720` | Primary application canvas |
| `--bg-surface` | `#17232D` | Topbar, sidebar, table headers, unified strips |
| `--bg-elevated` | `#1D2B37` | Cards, DAG nodes, modals, hover surfaces |
| `--border-subtle` | `#2C3B48` | Hairline dividers and container borders |
| `--border-strong` | `#3B4D5E` | Inputs, interactive control borders, active outlines |
| `--text-primary` | `#E6EDF3` | Headings, run titles, primary metric values |
| `--text-secondary` | `#B0BDC8` | Body copy, labels, metadata |
| `--text-muted` | `#8899A6` | Secondary timestamps, placeholders, muted notes |
| `--accent` | `#8ABDE2` | Primary actions, active selections, focus rings, running state |
| `--accent-ink` | `#0F1720` | Text on solid `--accent` buttons (8.99:1 contrast) |
| `--success` | `#80C5A0` | Completed, succeeded, database healthy |
| `--warning` | `#D8B16D` | Awaiting approval, queued, continuing, retrying |
| `--danger` | `#E58D8D` | Failed, dead-letter, cancelled, destructive actions |

**Surface & Elevation Rules:**
- Use `1px solid var(--border-subtle)` and surface contrast instead of drop shadows or neon glows.
- Set `color-scheme: dark` on `:root` so native form controls and scrollbars match the dark theme.

---

## 2. Typography

- **UI Sans:** `'Inter', system-ui, -apple-system, sans-serif`
- **Monospace:** `'JetBrains Mono', ui-monospace, SFMono-Regular, monospace` — used **sparingly** for UUID prefixes, step IDs, idempotency keys, timestamps, and JSON payloads.
- **Tabular Numerals:** `font-variant-numeric: tabular-nums` is mandatory on metric values, durations, attempt numbers, retry counts, and timestamps.
- **Scale:**
  - Page / Run Title: `18px`, weight `600`, line-height `1.3`
  - Section Title: `13px`, weight `600`
  - Body / Table Cell: `12.5px–13px`, line-height `1.45`
  - Label / Badge / Meta: `11px–11.5px`, weight `500–600`

---

## 3. Spacing, Radii & Layout Geometry

- **Spacing Scale:** `4px` base unit (`4px`, `8px`, `12px`, `16px`, `20px`, `24px`).
- **Radii:**
  - `--radius-sm`: `6px` (chips, inputs, small buttons, code blocks)
  - `--radius-md`: `8px` (buttons, DAG nodes, run items)
  - `--radius-lg`: `10px` (cards, modals)
  - `--radius-pill`: `999px` (status badges, header pills)
- **Layout:**
  - Topbar height: `56px`
  - Desktop sidebar (`>= 1024px`): `256px` expanded / `68px` collapsed icon rail (persisted in `localStorage` under `latchline_sidebar_collapsed`)
  - Compact/mobile drawer (`< 1024px`): `280px` off-canvas slide-over drawer with backdrop
  - Every grid/flex child holding dynamic text or tables must set `min-width: 0` to prevent horizontal page overflow.

---

## 4. Components

- **Buttons:** Standard height `34px` (`28px` compact), `6px 12px` padding, `var(--radius-md)`, `1px solid var(--border-strong)`, clear `:focus-visible` `2px solid var(--accent)` outline. Primary buttons use `background: var(--accent); color: var(--accent-ink)`.
- **Inputs & Textareas:** `background: var(--bg-canvas)`, `1px solid var(--border-strong)`, `var(--radius-sm)`, `var(--text-primary)`.
- **Status Indicators:** Human-readable labels (`Awaiting Approval`, `Completed`, `Running`, `Failed`, `Cancelled`, `Dead Letter`) paired with tinted semantic backgrounds (`rgba(..., 0.14)`) and matching semantic text.
- **Tables:** Wrapped in `.table-wrap` (`overflow-x: auto; max-width: 100%`) with `tabular-nums`, top-aligned cells, and readable minimum column widths so narrow screens scroll cleanly inside the card without bloating row height.
- **Modals:** Constrained to `max-height: calc(100vh - 32px)` using a flex column with a fixed header, scrollable body (`overflow-y: auto`), and sticky action footer (`Cancel` / `Start Run`), supporting `Escape` to close.

---

## 5. Responsive Breakpoints

- **Desktop (`>= 1024px`):** Persistent collapsible sidebar (`256px` expanded / `68px` collapsed), single-row 6-segment Operational Health Strip, 3-column Quick Start cards, side-by-side DAG levels, scrollable table wrappers.
- **Compact / Mobile Drawer (`< 1024px`):** Sidebar hidden off-canvas behind a topbar menu toggle (`280px` slide-over drawer with backdrop, focus trap, `Escape` to close, closes on run selection), 3×2 Operational Health Strip (`640px–1023px`) or 2×3 strip (`< 640px`), single-column Quick Start cards, zero horizontal page overflow.
