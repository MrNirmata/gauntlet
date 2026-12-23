import type { Difference, EquityPoint, Estimate } from "../types.ts";
import { amount, count, percent, table, timeText } from "./format.ts";
import { type Element, h, type Loose } from "./tree.ts";

// Charts as SVG, drawn from the numbers. Each one is an image with a sentence
// that says what it shows, and has the numbers in a table next to it.

const WIDTH = 720;
const LEFT = 76;
const RIGHT = 14;
const TOP = 12;
const PLOT = 150;
const GAP = 34;
const FALL = 80;
const BOTTOM = 24;
const TABLE_ROWS = 60;

// Round values from low to high, about as many as asked for.
export function ticks(low: number, high: number, wanted: number): number[] {
  if (!(high > low)) return [low];
  const rough = (high - low) / wanted;
  const power = 10 ** Math.floor(Math.log10(rough));
  const step = [1, 2, 5, 10].map((n) => n * power).find((n) => n >= rough);
  if (step === undefined) return [low];
  const found: number[] = [];
  for (let n = Math.ceil(low / step); n * step <= high; n += 1) {
    found.push(Number((n * step).toPrecision(12)));
  }
  return found;
}

const at = (value: number): string => value.toFixed(1);

function line(
  points: readonly EquityPoint[],
  x: (t: number) => number,
  y: (point: EquityPoint) => number,
): string {
  return points.map((point) => `${at(x(point.t))},${at(y(point))}`).join(" ");
}

export function equityChart(
  points: readonly EquityPoint[],
  maxDrawdown: number | undefined,
): Loose {
  const first = points[0];
  const last = points.at(-1);
  if (!first || !last) {
    return h("p", { class: "soft" }, "No equity is recorded yet.");
  }
  let low = first;
  let high = first;
  let deepest = first;
  for (const point of points) {
    if (point.equity < low.equity) low = point;
    if (point.equity > high.equity) high = point;
    if (point.drawdown > deepest.drawdown) deepest = point;
  }
  const pad =
    (high.equity - low.equity) * 0.05 || Math.abs(high.equity) * 0.01 || 1;
  const [from, to] = [low.equity - pad, high.equity + pad];
  const span = last.t - first.t || 1;
  const x = (t: number): number =>
    LEFT + ((t - first.t) / span) * (WIDTH - LEFT - RIGHT);
  const y = (value: number): number =>
    TOP + PLOT - ((value - from) / (to - from)) * PLOT;
  const top = TOP + PLOT + GAP;
  const floor = Math.max(deepest.drawdown, maxDrawdown ?? 0, 0.01) * 1.05;
  const down = (share: number): number => top + (share / floor) * FALL;
  const height = top + FALL + BOTTOM;
  const across = (value: number, text: string, className = "grid"): Loose => [
    h("line", {
      class: className,
      x1: LEFT,
      x2: WIDTH - RIGHT,
      y1: at(value),
      y2: at(value),
    }),
    h("text", { x: LEFT - 8, y: at(value + 3.5), "text-anchor": "end" }, text),
  ];
  const said = `Equity from ${amount(first.equity.toFixed(2))} at ${timeText(first.t)} to ${amount(last.equity.toFixed(2))} at ${timeText(last.t)}. Lowest ${amount(low.equity.toFixed(2))}, highest ${amount(high.equity.toFixed(2))}. The largest drawdown is ${percent(deepest.drawdown, 2)} at ${timeText(deepest.t)}.`;
  const every = Math.ceil(points.length / TABLE_ROWS);
  const listed = points.filter(
    (_, index) => index % every === 0 || index === points.length - 1,
  );
  return [
    h("p", {}, said),
    h(
      "div",
      {
        class: "scroll chart",
        role: "region",
        "aria-label": "Chart",
        tabindex: 0,
      },
      h(
        "svg",
        { viewBox: `0 0 ${WIDTH} ${height}`, role: "img", "aria-label": said },
        ticks(from, to, 4).map((value) =>
          across(
            y(value),
            count(value) === "0" && value !== 0
              ? String(value)
              : amount(String(value)),
          ),
        ),
        h("polyline", {
          class: "curve",
          points: line(points, x, (p) => y(p.equity)),
        }),
        h(
          "text",
          { x: LEFT, y: top - 10, class: "name" },
          "Drawdown from the peak",
        ),
        ticks(0, floor, 2).map((value) => across(down(value), percent(value))),
        h("polyline", {
          class: "curve",
          points: line(points, x, (p) => down(p.drawdown)),
        }),
        maxDrawdown === undefined
          ? undefined
          : [
              h("line", {
                class: "limit",
                x1: LEFT,
                x2: WIDTH - RIGHT,
                y1: at(down(maxDrawdown)),
                y2: at(down(maxDrawdown)),
              }),
              h(
                "text",
                {
                  x: WIDTH - RIGHT,
                  y: at(down(maxDrawdown) - 4),
                  "text-anchor": "end",
                },
                `limit ${percent(maxDrawdown)}`,
              ),
            ],
        h("text", { x: LEFT, y: height - 6 }, timeText(first.t)),
        h(
          "text",
          { x: WIDTH - RIGHT, y: height - 6, "text-anchor": "end" },
          timeText(last.t),
        ),
      ),
    ),
    h(
      "details",
      {},
      h(
        "summary",
        {},
        every === 1
          ? "The numbers"
          : `The numbers, one of every ${every} points`,
      ),
      table(
        "Equity and drawdown",
        [
          { head: "Time" },
          { head: "Equity", number: true },
          { head: "Drawdown", number: true },
        ],
        listed.map((point, index) => ({
          key: `${point.t} ${index}`,
          cells: [
            timeText(point.t),
            amount(point.equity.toFixed(2)),
            percent(point.drawdown, 2),
          ],
        })),
      ),
    ),
  ];
}

const PLOT_WIDTH = 180;
const PLOT_HEIGHT = 20;
const EDGE = 7;

// An interval as a line with its value as a dot, on a scale that is the same
// in every row. The numbers stand next to it.
export function intervalPlot(
  { value, low, high }: Estimate | Difference,
  from: number,
): Element {
  const x = (share: number): string =>
    at(EDGE + ((share - from) / (1 - from)) * (PLOT_WIDTH - 2 * EDGE));
  const middle = PLOT_HEIGHT / 2;
  return h(
    "svg",
    {
      class: "interval",
      viewBox: `0 0 ${PLOT_WIDTH} ${PLOT_HEIGHT}`,
      role: "img",
      "aria-label": `${percent(value)}, from ${percent(low)} to ${percent(high)}, on a scale from ${percent(from, 0)} to 100%`,
    },
    [from, (from + 1) / 2, 1].map((tick, index) =>
      h("line", {
        class: index === 1 && from < 0 ? "axis" : "grid",
        x1: x(tick),
        x2: x(tick),
        y1: 0,
        y2: PLOT_HEIGHT,
      }),
    ),
    h("line", {
      class: "span",
      x1: x(low),
      x2: x(high),
      y1: middle,
      y2: middle,
    }),
    h("circle", { class: "dot", cx: x(value), cy: middle, r: 4 }),
  );
}
