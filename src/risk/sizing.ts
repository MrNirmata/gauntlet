import { GauntletError } from "../base/errors.ts";
import { abs, div, type Fixed, fromFloat, mul } from "../base/fixed.ts";
import { roundSize } from "../market/price.ts";

// For the layer above. These propose a position, and nothing here knows a
// limit of the gate or asks it. A proposal that is too large is refused there
// like any other order.

// The share of equity at which one position moves the account by the
// target in a day, one standard deviation. A quiet market asks for a large
// position just before it stops being quiet, so there is a cap.
export function volatilityTarget(options: {
  // One day, as fractions.
  readonly targetVolatility: number;
  readonly assetVolatility: number;
  // Largest share of equity, above 1 with leverage.
  readonly cap: number;
}): number {
  const target = positive(options.targetVolatility, "targetVolatility");
  const asset = positive(options.assetVolatility, "assetVolatility");
  return Math.min(target / asset, positive(options.cap, "cap"));
}

export type KellyInput = {
  // Of one period, from this many of them.
  readonly mean: number;
  readonly deviation: number;
  readonly observations: number;
  // Of the full Kelly stake, at most 1.
  readonly fraction: number;
  readonly cap: number;
};

export type KellyStake = {
  // Signed share of equity, after everything below.
  readonly share: number;
  // Mean over variance: right if the mean were known.
  readonly full: number;
  // Weight of the estimate, 0 to 1.
  readonly weight: number;
};

// The full stake takes the measured mean for the true one. The error of a mean
// is as large as most means are. With no prior knowledge but that the mean is
// near zero, the best estimate is the measured one times t^2 / (1 + t^2),
// where t is the mean over its standard error: one half at t = 1, and nine
// tenths at t = 3.
export function fractionalKelly(input: KellyInput): KellyStake {
  const { mean, observations } = input;
  if (!Number.isFinite(mean)) throw invalid("mean is not a number");
  const deviation = positive(input.deviation, "deviation");
  const fraction = positive(input.fraction, "fraction");
  if (fraction > 1) throw invalid("fraction is above 1, which is over-betting");
  const cap = positive(input.cap, "cap");
  if (!Number.isInteger(observations) || observations < 2) {
    throw invalid("observations is an integer from 2");
  }
  const full = mean / deviation ** 2;
  const square = (mean / deviation) ** 2 * observations;
  const weight =
    square === Number.POSITIVE_INFINITY ? 1 : square / (1 + square);
  const stake = fraction * weight * full;
  return { share: Math.max(-cap, Math.min(cap, stake)), full, weight };
}

// The signed size of a position worth this share of the equity, rounded
// towards zero on the grid of the instrument.
export function sizeOfShare(
  instrument: Parameters<typeof roundSize>[0],
  equity: Fixed,
  mark: Fixed,
  share: number,
): Fixed {
  if (!Number.isFinite(share)) throw invalid("share is not a number");
  if (mark <= 0n) throw invalid("mark is not a price");
  if (equity <= 0n) return 0n as Fixed;
  const notional = mul(equity, abs(fromFloat(share, "down")), "down");
  const size = roundSize(instrument, div(notional, mark, "down"));
  return (share < 0 ? -size : size) as Fixed;
}

function positive(value: number, name: string): number {
  if (!(value > 0) || !Number.isFinite(value)) {
    throw invalid(`${name} is ${value}, and has to be above zero`);
  }
  return value;
}

function invalid(message: string): GauntletError {
  return new GauntletError("invalid-argument", message);
}
