// The look of the page. The colours are those of the eval report. One of them
// is an accent, for links, focus, and what is drawn from data. Green, red, and
// amber only repeat what a word and a shape say already.
export const STYLE = `
:root { color-scheme: light dark; --page: #f9f9f9; --surface: #ffffff; --ink: #191919; --soft: #5f5f5f; --grid: #e2e2e2; --axis: #b5b5b5; --mark: #1f6fc4; --good: #006c10; --bad: #b32728; --open: #7a5200; --mono: ui-monospace, "SF Mono", Menlo, Consolas, monospace; }
@media (prefers-color-scheme: dark) { :root { --page: #0e0e0e; --surface: #191919; --ink: #ebebeb; --soft: #a3a3a3; --grid: #303030; --axis: #565656; --mark: #6db0f7; --good: #53c556; --bad: #f08b8b; --open: #fbb315; } }
* { box-sizing: border-box; }
html { -webkit-text-size-adjust: 100%; }
body { margin: 0; background: var(--page); color: var(--ink); font: 14px/1.45 system-ui, sans-serif; }
.boot { padding: 1rem; }
a { color: var(--mark); text-underline-offset: .15em; }
:focus-visible { outline: 2px solid var(--mark); outline-offset: 2px; }
main:focus { outline: 0; }
.skip { position: absolute; left: -100rem; top: 0; padding: .5rem 1rem; background: var(--surface); z-index: 2; }
.skip:focus { left: 0; }
header { display: flex; flex-wrap: wrap; align-items: center; gap: .3rem 1.5rem; padding: .5rem 1rem; background: var(--surface); border-bottom: 1px solid var(--grid); }
header .name { font-size: 1rem; }
header ul { display: flex; flex-wrap: wrap; gap: 0 .2rem; margin: 0; padding: 0; list-style: none; }
header li a { display: block; padding: .35rem .55rem; color: var(--ink); text-decoration: none; border-bottom: 2px solid transparent; }
header li a:hover { border-bottom-color: var(--axis); }
header li a[aria-current] { border-bottom-color: var(--mark); font-weight: 600; }
.count { font-weight: 600; color: var(--open); font-variant-numeric: tabular-nums; }
.who { margin-left: auto; display: flex; flex-wrap: wrap; align-items: center; gap: .3rem .8rem; color: var(--soft); overflow-wrap: anywhere; }
.said { position: absolute; width: 1px; height: 1px; overflow: hidden; clip-path: inset(50%); white-space: nowrap; }
main { max-width: 84rem; margin: 0 auto; padding: 1rem; }
h1 { font-size: 1.3rem; line-height: 1.3; margin: .2rem 0 .8rem; overflow-wrap: anywhere; }
h2 { font-size: 1.05rem; margin: 1.6rem 0 .5rem; overflow-wrap: anywhere; }
h3 { font-size: .93rem; margin: 1rem 0 .3rem; }
h1 code, h2 code { font-size: .92em; }
p { margin: .4rem 0; max-width: 52rem; }
ul { margin: .4rem 0; padding-left: 1.3rem; }
code, pre { font-family: var(--mono); font-size: .92em; }
code { overflow-wrap: anywhere; }
pre { margin: .2rem 0; padding: .5rem .7rem; max-height: 22rem; overflow: auto; background: var(--page); border: 1px solid var(--grid); border-radius: 3px; white-space: pre-wrap; overflow-wrap: anywhere; line-height: 1.5; }
pre.args { max-height: none; border-color: var(--axis); }
.soft { color: var(--soft); }
.scroll { overflow-x: auto; margin: .4rem 0 .8rem; background: var(--surface); border: 1px solid var(--grid); border-radius: 3px; }
table { border-collapse: collapse; width: 100%; }
caption { padding: .4rem .7rem; text-align: left; color: var(--soft); }
th, td { padding: .32rem .7rem; text-align: left; vertical-align: top; border-top: 1px solid var(--grid); font-weight: 400; overflow: hidden; }
thead th { color: var(--soft); white-space: nowrap; }
tbody th { white-space: nowrap; }
tbody th code { overflow-wrap: normal; }
td { overflow-wrap: anywhere; min-width: 6.5rem; }
td .state { white-space: nowrap; }
tr.more > td { border-top: 0; padding-top: 0; overflow: visible; }
.number { text-align: right; white-space: nowrap; font-family: var(--mono); font-size: .92em; line-height: 1.576; font-variant-numeric: tabular-nums; }
thead .number { font: inherit; }
time { white-space: nowrap; font-variant-numeric: tabular-nums; }
.task { display: block; max-width: 26rem; max-height: 2.9em; overflow: hidden; }
.state svg { display: inline-block; width: .8em; height: .8em; margin-right: .35em; vertical-align: -.05em; fill: none; stroke: currentColor; stroke-width: 1.8; }
.state .solid { fill: currentColor; }
.state.good svg, .note.good .state { color: var(--good); }
.state.bad, .note.bad .state { color: var(--bad); }
.state.ask, .note.ask .state { color: var(--open); }
.state.busy svg { color: var(--mark); }
.facts { display: grid; gap: .15rem 0; margin: .4rem 0; }
.facts > div { display: grid; grid-template-columns: 13rem minmax(0, 1fr); gap: 0 1rem; }
.facts dt { color: var(--soft); }
.facts dd { margin: 0; overflow-wrap: anywhere; overflow: hidden; }
.note { margin: .4rem 0 .9rem; padding: .45rem .7rem; background: var(--surface); border: 1px solid var(--axis); border-radius: 3px; overflow-wrap: anywhere; }
.note.bad { border-color: var(--bad); }
.note.ask { border-color: var(--open); }
.empty { max-width: 52rem; }
.question { margin: 1rem 0 1.2rem; padding: .2rem 1rem 1rem; background: var(--surface); border: 1px solid var(--axis); border-radius: 3px; }
.question h2 { margin-top: .8rem; }
.field { margin: .8rem 0 .5rem; max-width: 40rem; }
.field label { display: block; margin-bottom: .2rem; }
input { width: 100%; padding: .4rem .5rem; font: inherit; color: inherit; background: var(--page); border: 1px solid var(--axis); border-radius: 3px; }
button { padding: .4rem .8rem; font: inherit; color: inherit; background: var(--surface); border: 1px solid var(--axis); border-radius: 3px; cursor: pointer; }
button:hover { border-color: var(--ink); }
button:disabled { color: var(--soft); border-style: dashed; cursor: default; }
button.main:enabled { border-color: var(--mark); color: var(--mark); font-weight: 600; }
button.danger:enabled { border-color: var(--bad); color: var(--bad); font-weight: 600; }
.buttons { display: flex; flex-wrap: wrap; gap: .6rem; margin-top: .6rem; }
.pager, .filter { display: flex; gap: 1.2rem; margin: .5rem 0; }
.filter a[aria-current] { color: var(--ink); font-weight: 600; text-decoration: none; }
summary { cursor: pointer; padding: .2rem 0; color: var(--mark); }
.stop { margin-top: 1rem; }
.timeline { margin: .4rem 0; padding: 0; list-style: none; background: var(--surface); border: 1px solid var(--grid); border-radius: 3px; }
.item { padding: .35rem .7rem; }
.item.step { border-top: 1px solid var(--axis); }
.item:first-child { border-top: 0; }
.item.quiet { color: var(--soft); }
.item .head { display: flex; flex-wrap: wrap; gap: 0 .9rem; align-items: baseline; }
.item .head time { color: var(--soft); }
.item .type { font-family: var(--mono); font-size: .92em; min-width: 11.5rem; }
.item .line { flex: 1 1 18rem; min-width: 0; overflow-wrap: anywhere; overflow: hidden; }
.item .facts, .item .block { margin-left: 1rem; }
.block { margin: .3rem 0 .5rem; }
.block .label { color: var(--soft); overflow-wrap: anywhere; }
.chart svg { display: block; width: 100%; min-width: 40rem; }
svg text { fill: var(--soft); font: 11px system-ui, sans-serif; }
svg .name { fill: var(--ink); }
svg .grid { stroke: var(--grid); }
svg .axis { stroke: var(--axis); }
svg .limit { stroke: var(--bad); stroke-dasharray: 5 4; }
svg .curve { fill: none; stroke: var(--mark); stroke-width: 1.6; stroke-linejoin: round; }
svg .span { stroke: var(--mark); stroke-width: 2; stroke-linecap: round; }
svg .dot { fill: var(--mark); stroke: var(--surface); stroke-width: 2; }
.interval { display: block; width: 180px; height: 20px; }
@media (max-width: 40rem) {
  main { padding: .7rem; }
  .who { margin-left: 0; }
  .facts > div { grid-template-columns: minmax(0, 1fr); margin-bottom: .3rem; }
  .question { padding: .1rem .7rem .8rem; }
  button { min-height: 2.6rem; }
  header li a { padding: .55rem .5rem; }
  .item .facts, .item .block { margin-left: 0; }
  tr.more > td > * { position: sticky; left: .7rem; max-width: calc(100vw - 3.2rem); }
}
@media (prefers-reduced-motion: no-preference) { a, button { transition: border-color .12s; } }
@media print { header, .stop, .buttons, .field { display: none; } pre { max-height: none; } }
`;
