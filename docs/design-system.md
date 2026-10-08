# Shared UI

The product site, browser demo, guides, and documentation use React and shared
shadcn/ui components in `frontend/components/ui`. The native service editor uses
the same color tokens and control styles while connecting to the configured platform.

`web/theme.css` owns all colors, typography, radii, and native control styles.
`frontend/ui.css` maps those semantic tokens to Tailwind utilities. Change tokens
there rather than introducing page-specific palettes. Product and documentation
styles are scoped to their page classes and only own layout.

`frontend/components/site-shell.tsx` owns navigation, mobile navigation, and the
footer. Static resource and legal pages reuse it through `frontend/site.tsx`.
`components.json` configures shadcn additions and the `@/` component aliases.

Run `npm run build:ui` to build the browser bundles. `npm start` builds them before
starting the static developer site; `npm run build` packages the full published site.
`npm run check` validates both the backend and frontend TypeScript projects.

The `/demo` checkout is an interactive, deterministic browser example. It needs
no account, runtime, workspace, saved draft, or API mutation. It demonstrates
workflow cases and step inspection; its outputs are not live Codex results.
Actual native execution remains in `/services` and dated recorded evidence is
linked from the guides page. Agent-facing Markdown URLs remain available.
