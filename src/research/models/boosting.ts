import { type Decoder, decoders as d } from "../../base/decode.ts";
import { GauntletError } from "../../base/errors.ts";
import type { Prng } from "../../base/prng.ts";
import type { Matrix } from "../../stats/index.ts";
import { type Sample, shares } from "./linear.ts";
import { logLoss, sigmoid } from "./logistic.ts";
import { loadState, type SavedModel, saveModel } from "./model.ts";

export type BoostingOptions = {
  readonly loss: "squared" | "logistic";
  readonly trees: number;
  readonly depth: number;
  readonly learningRate: number;
  // Rows on each side of a split.
  readonly minRows: number;
  readonly l2: number;
  readonly bins?: number;
  // Share of the rows each tree sees.
  readonly rowShare?: number;
  // For each column: 1 when the prediction must not fall as it rises, -1 when
  // it must not rise, 0 for either.
  readonly monotone?: readonly number[];
  // Rows that come later than the training rows. Growing stops when the loss
  // on them has not improved for `patience` trees, and the trees after the
  // best one are dropped.
  readonly validation?: Sample;
  readonly patience?: number;
  readonly prng: Prng;
};

// Children are indices into the same list. A leaf has feature -1.
type Node = {
  readonly feature: number;
  // Left when the value is at or below it.
  readonly threshold: number;
  readonly left: number;
  readonly right: number;
  readonly value: number;
};

type Tree = readonly Node[];

const MAX_TREES = 5000;
const MAX_DEPTH = 10;
const MAX_BINS = 256;

const nodeDecoder: Decoder<Node> = d.object({
  feature: d.integer({ min: -1 }),
  threshold: d.number(),
  left: d.integer({ min: 0 }),
  right: d.integer({ min: 0 }),
  value: d.number(),
});

// Gradient boosted trees on histograms, with second-order steps (Chen and
// Guestrin, 2016). Small on purpose: hourly returns hold too little signal
// for deep trees or many of them.
export class BoostedTrees {
  readonly kind = "boosting";
  readonly loss: "squared" | "logistic";
  readonly columns: number;
  readonly base: number;
  readonly trees: readonly Tree[];

  private constructor(state: {
    readonly loss: "squared" | "logistic";
    readonly columns: number;
    readonly base: number;
    readonly trees: readonly Tree[];
  }) {
    this.loss = state.loss;
    this.columns = state.columns;
    this.base = state.base;
    this.trees = state.trees;
  }

  static fit(sample: Sample, options: BoostingOptions): BoostedTrees {
    checkOptions(options, sample.x.columns);
    const { loss, learningRate, validation, prng } = options;
    const { x, y } = sample;
    if (loss === "logistic" && y.some((value) => !(value >= 0 && value <= 1))) {
      throw new GauntletError("invalid-argument", "a target is from 0 to 1");
    }
    const share = shares(sample);
    // Weights around one, so that l2 means the same for any number of rows.
    const weights = share.map((value) => value * x.rows);
    const middle = y.reduce(
      (sum, value, i) => sum + value * (share[i] as number),
      0,
    );
    const base = loss === "squared" ? middle : safeLogit(middle);
    const binned = binColumns(x, options.bins ?? 64);
    const scores = new Float64Array(x.rows).fill(base);
    const gradient = new Float64Array(x.rows);
    const hessian = new Float64Array(x.rows);
    const trees: Tree[] = [];
    const judge = validation && new Judge(validation, loss, base);
    let bestCount = 0;
    let bestLoss = judge?.loss() ?? 0;
    for (let turn = 0; turn < options.trees; turn += 1) {
      for (let i = 0; i < x.rows; i += 1) {
        const weight = weights[i] as number;
        const score = scores[i] as number;
        const p = loss === "squared" ? score : sigmoid(score);
        gradient[i] = weight * (p - (y[i] as number));
        hessian[i] = weight * (loss === "squared" ? 1 : p * (1 - p));
      }
      const rows: number[] = [];
      for (let i = 0; i < x.rows; i += 1) {
        if ((options.rowShare ?? 1) >= 1 || prng.chance(options.rowShare ?? 1))
          rows.push(i);
      }
      const tree = grow(binned, gradient, hessian, rows, options).map(
        (node) => ({ ...node, value: node.value * learningRate }),
      );
      // Nothing left to split on. More trees would only move the base.
      if (tree.length === 1 && (options.rowShare ?? 1) >= 1) break;
      trees.push(tree);
      for (let i = 0; i < x.rows; i += 1) {
        scores[i] = (scores[i] as number) + treeValue(tree, (j) => x.get(i, j));
      }
      if (!judge) continue;
      judge.add(tree);
      const now = judge.loss();
      if (now < bestLoss) {
        bestLoss = now;
        bestCount = trees.length;
      } else if (trees.length - bestCount >= (options.patience ?? 20)) {
        break;
      }
    }
    return new BoostedTrees({
      loss,
      columns: x.columns,
      base,
      trees: judge ? trees.slice(0, bestCount) : trees,
    });
  }

  static load(saved: SavedModel): BoostedTrees {
    const state = loadState(
      "boosting",
      saved,
      d.object({
        loss: d.enumeration(["squared", "logistic"]),
        columns: d.integer({ min: 1 }),
        base: d.number(),
        trees: d.array(d.array(nodeDecoder, { min: 1 }), { max: MAX_TREES }),
      }),
    );
    for (const tree of state.trees) {
      tree.forEach((node, index) => {
        // A child that comes later is a tree. One that does not is a loop.
        const sound =
          node.feature === -1 ||
          (node.feature < state.columns &&
            node.left > index &&
            node.right > index &&
            node.left < tree.length &&
            node.right < tree.length);
        if (!sound) {
          throw new GauntletError("corrupt", "a tree has no valid shape");
        }
      });
    }
    return new BoostedTrees(state);
  }

  // The sum of the trees: the prediction, or its log odds.
  score(row: ArrayLike<number>): number {
    if (row.length !== this.columns) {
      throw new GauntletError(
        "invalid-argument",
        `a row of ${row.length} for ${this.columns} columns`,
      );
    }
    return this.trees.reduce(
      (sum, tree) => sum + treeValue(tree, (j) => row[j] as number),
      this.base,
    );
  }

  predict(row: ArrayLike<number>): number {
    const score = this.score(row);
    return this.loss === "squared" ? score : sigmoid(score);
  }

  save(): SavedModel {
    return saveModel("boosting", {
      loss: this.loss,
      columns: this.columns,
      base: this.base,
      trees: this.trees.map((tree) => tree.map((node) => ({ ...node }))),
    });
  }
}

function safeLogit(p: number): number {
  const inside = Math.min(1 - 1e-6, Math.max(1e-6, p));
  return Math.log(inside / (1 - inside));
}

function checkOptions(options: BoostingOptions, columns: number): void {
  const { trees, depth, learningRate, minRows, l2, monotone } = options;
  const bins = options.bins ?? 64;
  const share = options.rowShare ?? 1;
  const patience = options.patience ?? 20;
  const inside = (value: number, low: number, high: number): boolean =>
    Number.isInteger(value) && value >= low && value <= high;
  if (
    !inside(trees, 1, MAX_TREES) ||
    !inside(depth, 1, MAX_DEPTH) ||
    !inside(bins, 2, MAX_BINS) ||
    !inside(minRows, 1, Number.MAX_SAFE_INTEGER) ||
    !inside(patience, 1, MAX_TREES) ||
    !(learningRate > 0 && learningRate <= 1) ||
    !(share > 0 && share <= 1) ||
    !(l2 >= 0)
  ) {
    throw new GauntletError(
      "invalid-argument",
      "a boosting option is out of range",
    );
  }
  if (
    monotone &&
    (monotone.length !== columns ||
      monotone.some((sign) => ![-1, 0, 1].includes(sign)))
  ) {
    throw new GauntletError(
      "invalid-argument",
      "monotone has -1, 0, or 1 for each column",
    );
  }
}

class Judge {
  readonly #sample: Sample;
  readonly #share: Float64Array;
  readonly #loss: "squared" | "logistic";
  readonly #scores: Float64Array;

  constructor(sample: Sample, loss: "squared" | "logistic", base: number) {
    this.#sample = sample;
    this.#share = shares(sample);
    this.#loss = loss;
    this.#scores = new Float64Array(sample.y.length).fill(base);
  }

  add(tree: Tree): void {
    const { x } = this.#sample;
    for (let i = 0; i < x.rows; i += 1) {
      this.#scores[i] =
        (this.#scores[i] as number) + treeValue(tree, (j) => x.get(i, j));
    }
  }

  loss(): number {
    return this.#scores.reduce((sum, score, i) => {
      const y = this.#sample.y[i] as number;
      const one =
        this.#loss === "squared" ? (score - y) ** 2 : logLoss(score, y);
      return sum + (this.#share[i] as number) * one;
    }, 0);
  }
}

function treeValue(tree: Tree, read: (column: number) => number): number {
  let node = tree[0] as Node;
  while (node.feature >= 0) {
    node = tree[
      read(node.feature) <= node.threshold ? node.left : node.right
    ] as Node;
  }
  return node.value;
}

type Binned = {
  // One column after the other.
  readonly bins: readonly Uint8Array[];
  // Upper edge of each bin but the last.
  readonly edges: readonly Float64Array[];
};

// Edges lie half way between two values that occur, at even ranks.
function binColumns(x: Matrix, count: number): Binned {
  const bins: Uint8Array[] = [];
  const edges: Float64Array[] = [];
  for (let j = 0; j < x.columns; j += 1) {
    const column = x.column(j);
    const sorted = column.slice().sort();
    const cuts: number[] = [];
    for (let part = 1; part < count; part += 1) {
      const at = Math.floor((part * sorted.length) / count);
      const below = sorted[at - 1];
      const above = sorted[at] as number;
      if (below === undefined || below === above) continue;
      const cut = below + (above - below) / 2;
      // Two neighbouring doubles have nothing in between.
      if (cut < above && cut > (cuts.at(-1) ?? Number.NEGATIVE_INFINITY)) {
        cuts.push(cut);
      }
    }
    edges.push(Float64Array.from(cuts));
    bins.push(
      Uint8Array.from(column, (value) => {
        let low = 0;
        let high = cuts.length;
        while (low < high) {
          const middle = (low + high) >> 1;
          if (value <= (cuts[middle] as number)) high = middle;
          else low = middle + 1;
        }
        return low;
      }),
    );
  }
  return { bins, edges };
}

type Work = {
  readonly rows: readonly number[];
  readonly depth: number;
  // What the leaves below may say, so that no split further down undoes the
  // order that a constrained split above has set.
  readonly low: number;
  readonly high: number;
  readonly index: number;
};

type Split = {
  readonly feature: number;
  readonly bin: number;
  readonly gain: number;
  readonly left: number;
  readonly right: number;
};

function grow(
  binned: Binned,
  gradient: Float64Array,
  hessian: Float64Array,
  rows: readonly number[],
  options: BoostingOptions,
): Node[] {
  const { l2, depth, monotone } = options;
  const nodes: Node[] = [];
  const leaf = (value: number): Node => ({
    feature: -1,
    threshold: 0,
    left: 0,
    right: 0,
    value,
  });
  const queue: Work[] = [
    {
      rows,
      depth: 0,
      low: Number.NEGATIVE_INFINITY,
      high: Number.POSITIVE_INFINITY,
      index: 0,
    },
  ];
  nodes.push(leaf(0));
  for (let work = queue.shift(); work; work = queue.shift()) {
    let g = 0;
    let h = 0;
    for (const row of work.rows) {
      g += gradient[row] as number;
      h += hessian[row] as number;
    }
    const value = best(g, h, l2, work.low, work.high);
    nodes[work.index] = leaf(value);
    if (work.depth >= depth) continue;
    const split = findSplit(binned, gradient, hessian, work, g, h, options);
    if (!split) continue;
    const column = binned.bins[split.feature] as Uint8Array;
    const sign = monotone?.[split.feature] ?? 0;
    const middle = (split.left + split.right) / 2;
    const left = nodes.length;
    nodes.push(leaf(split.left), leaf(split.right));
    nodes[work.index] = {
      feature: split.feature,
      threshold: (binned.edges[split.feature] as Float64Array)[
        split.bin
      ] as number,
      left,
      right: left + 1,
      value,
    };
    const goesLeft = (row: number): boolean =>
      (column[row] as number) <= split.bin;
    queue.push(
      {
        rows: work.rows.filter(goesLeft),
        depth: work.depth + 1,
        low: sign < 0 ? middle : work.low,
        high: sign > 0 ? middle : work.high,
        index: left,
      },
      {
        rows: work.rows.filter((row) => !goesLeft(row)),
        depth: work.depth + 1,
        low: sign > 0 ? middle : work.low,
        high: sign < 0 ? middle : work.high,
        index: left + 1,
      },
    );
  }
  return nodes;
}

function best(
  g: number,
  h: number,
  l2: number,
  low: number,
  high: number,
): number {
  const free = h + l2 > 0 ? -g / (h + l2) : 0;
  return Math.min(high, Math.max(low, free));
}

// How much a leaf with this value takes off the loss.
function worth(g: number, h: number, l2: number, value: number): number {
  return -(g * value + ((h + l2) * value * value) / 2);
}

function findSplit(
  binned: Binned,
  gradient: Float64Array,
  hessian: Float64Array,
  work: Work,
  g: number,
  h: number,
  { l2, minRows, monotone }: BoostingOptions,
): Split | undefined {
  const { rows, low, high } = work;
  if (rows.length < 2 * minRows) return undefined;
  const whole = worth(g, h, l2, best(g, h, l2, low, high));
  let found: Split | undefined;
  binned.bins.forEach((column, feature) => {
    const width = (binned.edges[feature] as Float64Array).length + 1;
    if (width < 2) return;
    const sumG = new Float64Array(width);
    const sumH = new Float64Array(width);
    const count = new Uint32Array(width);
    for (const row of rows) {
      const bin = column[row] as number;
      sumG[bin] = (sumG[bin] as number) + (gradient[row] as number);
      sumH[bin] = (sumH[bin] as number) + (hessian[row] as number);
      count[bin] = (count[bin] as number) + 1;
    }
    const sign = monotone?.[feature] ?? 0;
    let leftG = 0;
    let leftH = 0;
    let leftCount = 0;
    for (let bin = 0; bin < width - 1; bin += 1) {
      leftG += sumG[bin] as number;
      leftH += sumH[bin] as number;
      leftCount += count[bin] as number;
      if (leftCount < minRows) continue;
      if (rows.length - leftCount < minRows) break;
      const left = best(leftG, leftH, l2, low, high);
      const right = best(g - leftG, h - leftH, l2, low, high);
      if (sign !== 0 && sign * (right - left) < 0) continue;
      const gain =
        worth(leftG, leftH, l2, left) +
        worth(g - leftG, h - leftH, l2, right) -
        whole;
      // More than rounding.
      if (gain > 1e-12 * Math.max(1, whole) && gain > (found?.gain ?? 0)) {
        found = { feature, bin, gain, left, right };
      }
    }
  });
  return found;
}
