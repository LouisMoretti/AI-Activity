# Dashboard and pages

[Project guide](../AGENTS.md) · Section numbers refer to the guide.

## 1. What this is

A public, multi-account, multi-device dashboard showing **real measured
usage** of AI coding tools. Current scope: **Claude Code, Codex, Cursor,
OpenCode and Antigravity ingestion**.
Cursor uses the activity card too, with no inferred quotas or context.
OpenCode has no quota of its own: its card shows the conversations active
now (a reply in the last 10 minutes; listed in creation order so parallel
ones never swap places), else the last one, on the right; today's tokens, conversations,
calls, models and providers on the left. Antigravity has two quota pools
(Gemini, Claude/GPT), each shown with its own 5-hour and weekly windows;
quotas are opt-in. Like Claude Code and Codex, it has a quota panel and a
details panel (the same activity view as OpenCode, `ActivityToolCard`); the
owner picks either or both, and a quota panel never switches to details.

Layout, top to bottom: token activity (centered year calendar, readout shows
today unless a day is hovered; the Weekly and Cumulative tabs likewise show
the last 7 days or the running total unless a week is hovered, focused or
tapped), five stats (all-time tokens, today, API value, sessions,
current streak; hover shows the split by tool and model, the value's
coverage and assumptions, or the longest streak), dashboard rows, recent
conversations (10 + "Show more"; each with its API-equivalent value inline
after its tokens, nothing when none of them is priced, and an info icon only
for a partial, lower-bound or older-rate value). The rows are the
owner's layout (`users.panels`: a JSON array of rows `{ratio, panels}`, NULL
for the default layout): each row holds one card (`full`), two (`half` =
50/50, `wide-left` = ⅔/⅓, `wide-right` = ⅓/⅔; a lone card in such a row
stretches full width) or three (`thirds`). Any tool (as its quota card,
its activity card, or both at once for Claude Code, Codex and Antigravity) and
any widget ("Today by tool": today's tokens split by tool, "Today by hour",
"Best day", "Leaderboard · 7 days") can go in any row, in any order; the
default (`DEFAULT_ROWS`, `shared/types.ts`) is Claude Code + Codex quotas
(`half`), then OpenCode + Today by tool (`wide-left`). The owner edits it in place
(Edit layout, then Save layout or Cancel), by drag and drop only, no button
on the cards: while editing, every card shows the fictional `/demo` data
(labeled "Sample data"), so the owner sees the final look, not their data.
A held card follows the pointer; where it will land in a row, an empty
dashed box of its final size opens and the other cards slide aside (180 ms,
translation only, none with reduced motion). Next to a card shares that row
(the widths follow the count: `ratioFor`); in the row holding the box,
moving past a neighbour takes 55 % of it, coming back the same from the
other side (inverted zones, as in SortableJS), so cards never flip back and
forth. Hit tests measure where cards end up, without the slide's current
translation (as dnd-kit measures layout), so they never wait for it. A thin band at a row's top or bottom edge (at most 28 px, and
the gap) shows a glowing line where a new row would open, the layout
without the held card around it: nothing shifts until the drop (as in
Notion or Atlassian's drop indicators; the keyboard shows the new row
itself). Over a card of a full row (three) the
two swap (the hovered card takes the held one's old place). A drawer of the
panels not shown sticks to the bottom of the window: drag one onto the
dashboard to add it; while a card is held it becomes "Drop here to remove".
The bar between two cards snaps their widths live to half and thirds. The
page scrolls once the pointer has stayed 300 ms within 40 px of the
window's top or bottom (70 px for touch; just above the drawer only while
it is stuck there), faster closer to the edge, and only towards cards still
out of view while the page can scroll: aiming at the drawer never scrolls
it away. Touch: a long press (350 ms) lifts a
card, a quick swipe scrolls. Keyboard, with nothing visible: Tab to a card
(or a drawer tile), Space or Enter lifts it, the arrows move it through every
possible place (Up / Down across rows and new-row slots), Space drops it,
Escape puts it back (also during a pointer drag); a live region says each step. Card content is inert
while editing. Visitors see the saved layout read-only.
Hidden tool cards trigger no tool-specific reads. On your own
page, a one-line box under the rows says how to add a tool (the install
command, Settings → Devices). No cost or
subscription tracking (removed on purpose): no plans, invoices or money
paid. The only money figure is the **API-equivalent value** (issue #113,
§4): measured tokens at published retail API rates, always labeled an
estimate (never "spend"), with the share of tokens priced when some have no known rate,
"—" (never $0) when none has. Only demo data carries a badge ("Demonstration data"). Palette: the
original dark theme; type: Geist, with Geist Mono only for ids and model
names. Quota bars carry a mark for how far into the window we are.

**Pages:** `/` shows "Sign in with GitHub", the only way in (a GitHub
user with no account yet gets one, unless an admin closed sign-up; while
no account exists, the first-account form asks for the setup code first);
once signed in it redirects to `/u/<you>`, so the address bar is the
shareable link; there is no password anywhere. Under the form, "See a demo" links to `/demo`;
signing in from `/demo` lands on your profile, not back on the demo.
`/u/<username>` is **public and read-only**, no account needed: activity,
stats, tools/quotas and conversations.
`/demo` is **public** too: the fictional dataset as the profile of a
fictional user, "Demo preview" (initial only, no picture), built in the
browser (no usage API call, no refresh). It lives only at `/demo`, never
under `/u/`, so a real account named `demo` is never mistaken for it.
`/leaderboard` is **public** too: every enabled account (idle ones last,
with zeros) ranked by tokens (default) or API-equivalent value over 7 days
/ 30 days / all time, with server-wide totals, the model split and a
global activity calendar.
`/friends` is signed-in only: it matches the viewer's public GitHub follows
by numeric id to enabled accounts here, with their public seven-day usage.
The GitHub list is cached for five minutes per numeric id and login; if GitHub
is unavailable, the page shows a retry action. The header (`SiteHeader`) is
the same on every page: logo, demo badge, and the
avatar menu (or "Sign in"), plus a breadcrumb of the current page
(`AI Activity / (picture) @name`, `/ (initial) Demo preview`, `/ Leaderboard`, `/ Friends`, `/ Settings`, `/ Admin panel`) that
replaces in-page titles. It never reads the route itself (`App.svelte`
passes the breadcrumb); site chrome (header and `SiteFooter`) is rendered
once in `App.svelte`, outside the pages. The footer, like the top of
README.md, says the project is not affiliated with or endorsed by the
makers of the tools it measures (their names are trademarks, used only to
identify them): keep both, and name any newly supported tool's owner in
them. Above it, one line tells every visitor about the site analytics
(counted on this server for its admins only, no cookie, nothing sent to
third parties, a random browser id kept 13 months) and links to
README.md's "Site analytics": keep it true to what is collected.
Clicking the avatar opens Your profile / Leaderboard / Friends / Settings / Admin
panel (admins) / Sign out. `/settings` (signed in) holds Account (the
profile from GitHub, read-only), Devices and a Danger zone
(delete your own activity, or your whole account); `/admin`
(admins) holds the server overview, the account-creation switch and the
users (make or remove admin, disable).

**Hard rule:** the demo dataset is fictional and deterministic. It is only
visible at `/demo`, always labeled "Demonstration data" (and ` · Demo` in
the tab title), and never presented as a real measurement: no real profile
ever shows it (`?demo=1` is gone and does nothing).
