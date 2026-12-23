import { invalid, wholeNumber } from "./check.ts";
import type { Series } from "./types.ts";

// Dense, row by row, over one Float64Array.
export class Matrix {
  readonly rows: number;
  readonly columns: number;
  readonly data: Float64Array;

  constructor(rows: number, columns: number, data?: Float64Array) {
    this.rows = wholeNumber(rows, "rows", 1);
    this.columns = wholeNumber(columns, "columns", 1);
    this.data = data ?? new Float64Array(rows * columns);
    if (this.data.length !== rows * columns) {
      throw invalid(
        `${this.data.length} values do not fill ${rows} by ${columns}`,
      );
    }
  }

  static fromRows(rows: readonly Series[]): Matrix {
    const width = rows[0]?.length ?? 0;
    const matrix = new Matrix(rows.length, width);
    rows.forEach((row, index) => {
      if (row.length !== width) {
        throw invalid(`row ${index} has ${row.length} values, not ${width}`);
      }
      matrix.data.set(row, index * width);
    });
    return matrix.#finite();
  }

  static fromColumns(columns: readonly Series[]): Matrix {
    return Matrix.fromRows(columns).transpose();
  }

  static identity(size: number): Matrix {
    const matrix = new Matrix(size, size);
    for (let index = 0; index < size; index += 1) matrix.set(index, index, 1);
    return matrix;
  }

  get(row: number, column: number): number {
    return this.data[row * this.columns + column] as number;
  }

  set(row: number, column: number, value: number): void {
    this.data[row * this.columns + column] = value;
  }

  row(index: number): Float64Array {
    return this.data.slice(index * this.columns, (index + 1) * this.columns);
  }

  column(index: number): Float64Array {
    const result = new Float64Array(this.rows);
    for (let row = 0; row < this.rows; row += 1) {
      result[row] = this.get(row, index);
    }
    return result;
  }

  copy(): Matrix {
    return new Matrix(this.rows, this.columns, this.data.slice());
  }

  transpose(): Matrix {
    const result = new Matrix(this.columns, this.rows);
    for (let row = 0; row < this.rows; row += 1) {
      for (let column = 0; column < this.columns; column += 1) {
        result.set(column, row, this.get(row, column));
      }
    }
    return result;
  }

  multiply(other: Matrix): Matrix {
    if (this.columns !== other.rows) {
      throw invalid(
        `${this.rows} by ${this.columns} times ${other.rows} by ${other.columns}`,
      );
    }
    const result = new Matrix(this.rows, other.columns);
    const width = other.columns;
    for (let row = 0; row < this.rows; row += 1) {
      for (let inner = 0; inner < this.columns; inner += 1) {
        const factor = this.get(row, inner);
        if (factor === 0) continue;
        for (let column = 0; column < width; column += 1) {
          const at = row * width + column;
          result.data[at] =
            (result.data[at] as number) + factor * other.get(inner, column);
        }
      }
    }
    return result;
  }

  apply(vector: Series): Float64Array {
    if (vector.length !== this.columns) {
      throw invalid(`a vector of ${vector.length} for ${this.columns} columns`);
    }
    const result = new Float64Array(this.rows);
    for (let row = 0; row < this.rows; row += 1) {
      let sum = 0;
      for (let column = 0; column < this.columns; column += 1) {
        sum += this.get(row, column) * (vector[column] as number);
      }
      result[row] = sum;
    }
    return result;
  }

  #finite(): Matrix {
    for (const value of this.data) {
      if (!Number.isFinite(value)) throw invalid(`a matrix entry is ${value}`);
    }
    return this;
  }
}

function square(matrix: Matrix): number {
  if (matrix.rows !== matrix.columns) {
    throw invalid(`${matrix.rows} by ${matrix.columns} is not square`);
  }
  return matrix.rows;
}

function symmetric(matrix: Matrix): number {
  const size = square(matrix);
  let largest = 0;
  for (const value of matrix.data) largest = Math.max(largest, Math.abs(value));
  for (let row = 0; row < size; row += 1) {
    for (let column = 0; column < row; column += 1) {
      const gap = Math.abs(matrix.get(row, column) - matrix.get(column, row));
      if (gap > 1e-10 * largest) throw invalid("the matrix is not symmetric");
    }
  }
  return size;
}

// The lower triangle L with L L' = matrix. A pivot this small next to its own
// diagonal entry is rounding, and a factor built on it is noise.
export function cholesky(matrix: Matrix): Matrix {
  const size = symmetric(matrix);
  const lower = new Matrix(size, size);
  for (let column = 0; column < size; column += 1) {
    let pivot = matrix.get(column, column);
    for (let k = 0; k < column; k += 1) pivot -= lower.get(column, k) ** 2;
    if (!(pivot > size * Number.EPSILON * matrix.get(column, column))) {
      throw invalid("the matrix is not positive definite");
    }
    const root = Math.sqrt(pivot);
    lower.set(column, column, root);
    for (let row = column + 1; row < size; row += 1) {
      let sum = matrix.get(row, column);
      for (let k = 0; k < column; k += 1) {
        sum -= lower.get(row, k) * lower.get(column, k);
      }
      lower.set(row, column, sum / root);
    }
  }
  return lower;
}

export function solveCholesky(lower: Matrix, right: Series): Float64Array {
  const size = square(lower);
  if (right.length !== size) {
    throw invalid(`${right.length} values for ${size} equations`);
  }
  const x = Float64Array.from(right);
  for (let row = 0; row < size; row += 1) {
    let sum = x[row] as number;
    for (let k = 0; k < row; k += 1)
      sum -= lower.get(row, k) * (x[k] as number);
    x[row] = sum / lower.get(row, row);
  }
  for (let row = size - 1; row >= 0; row -= 1) {
    let sum = x[row] as number;
    for (let k = row + 1; k < size; k += 1) {
      sum -= lower.get(k, row) * (x[k] as number);
    }
    x[row] = sum / lower.get(row, row);
  }
  return x;
}

// Gaussian elimination with partial pivoting.
export function solve(matrix: Matrix, right: Series): Float64Array {
  const size = square(matrix);
  if (right.length !== size) {
    throw invalid(`${right.length} values for ${size} equations`);
  }
  const a = matrix.copy();
  const x = Float64Array.from(right);
  let largest = 0;
  for (const value of a.data) largest = Math.max(largest, Math.abs(value));
  for (let column = 0; column < size; column += 1) {
    let pivot = column;
    for (let row = column + 1; row < size; row += 1) {
      if (Math.abs(a.get(row, column)) > Math.abs(a.get(pivot, column))) {
        pivot = row;
      }
    }
    const lead = a.get(pivot, column);
    if (!(Math.abs(lead) > size * Number.EPSILON * largest)) {
      throw invalid("the matrix is singular");
    }
    if (pivot !== column) {
      const held = a.row(pivot);
      a.data.set(a.row(column), pivot * size);
      a.data.set(held, column * size);
      const value = x[pivot] as number;
      x[pivot] = x[column] as number;
      x[column] = value;
    }
    for (let row = column + 1; row < size; row += 1) {
      const factor = a.get(row, column) / lead;
      if (factor === 0) continue;
      for (let k = column; k < size; k += 1) {
        a.set(row, k, a.get(row, k) - factor * a.get(column, k));
      }
      x[row] = (x[row] as number) - factor * (x[column] as number);
    }
  }
  for (let row = size - 1; row >= 0; row -= 1) {
    let sum = x[row] as number;
    for (let k = row + 1; k < size; k += 1) {
      sum -= a.get(row, k) * (x[k] as number);
    }
    x[row] = sum / a.get(row, row);
  }
  return x;
}

export type Qr = {
  // rows by columns, with orthonormal columns.
  readonly q: Matrix;
  // Upper triangular, with a diagonal that is not negative.
  readonly r: Matrix;
};

// The thin factorization, by Householder reflections. Least squares goes
// through this and not through X'X, which squares the condition number.
export function qr(matrix: Matrix): Qr {
  const { rows, columns } = matrix;
  if (rows < columns) throw invalid(`${rows} rows for ${columns} columns`);
  const a = matrix.copy();
  const reflectors: Float64Array[] = [];
  for (let k = 0; k < columns; k += 1) {
    let scale = 0;
    for (let row = k; row < rows; row += 1) {
      scale = Math.hypot(scale, a.get(row, k));
    }
    const v = new Float64Array(rows);
    if (scale > 0) {
      const lead = a.get(k, k);
      const target = lead > 0 ? -scale : scale;
      for (let row = k; row < rows; row += 1) v[row] = a.get(row, k);
      v[k] = lead - target;
      reflect(a, v, k, k);
    }
    reflectors.push(v);
  }
  const q = new Matrix(rows, columns);
  for (let index = 0; index < columns; index += 1) q.set(index, index, 1);
  for (let k = columns - 1; k >= 0; k -= 1) {
    reflect(q, reflectors[k] as Float64Array, k, k);
  }
  const r = new Matrix(columns, columns);
  for (let row = 0; row < columns; row += 1) {
    const sign = a.get(row, row) < 0 ? -1 : 1;
    for (let column = row; column < columns; column += 1) {
      r.set(row, column, sign * a.get(row, column));
    }
    if (sign < 0) {
      for (let k = 0; k < rows; k += 1) q.set(k, row, -q.get(k, row));
    }
  }
  return { q, r };
}

// Applies I - 2vv'/v'v to the columns from firstColumn on. v is zero above
// firstRow.
function reflect(
  a: Matrix,
  v: Float64Array,
  firstRow: number,
  firstColumn: number,
): void {
  let norm = 0;
  for (let row = firstRow; row < a.rows; row += 1) {
    norm += (v[row] as number) ** 2;
  }
  if (norm === 0) return;
  for (let column = firstColumn; column < a.columns; column += 1) {
    let dot = 0;
    for (let row = firstRow; row < a.rows; row += 1) {
      dot += (v[row] as number) * a.get(row, column);
    }
    const factor = (2 * dot) / norm;
    for (let row = firstRow; row < a.rows; row += 1) {
      a.set(row, column, a.get(row, column) - factor * (v[row] as number));
    }
  }
}

export type Eigen = {
  // Largest first.
  readonly values: Float64Array;
  // Column k belongs to value k and has length 1.
  readonly vectors: Matrix;
};

const JACOBI_SWEEPS = 60;

// Cyclic Jacobi. Slower than tridiagonal QR above a few hundred rows, and
// accurate for the small eigenvalues of a covariance matrix.
export function eigenSymmetric(matrix: Matrix): Eigen {
  const size = symmetric(matrix);
  const a = matrix.copy();
  const v = Matrix.identity(size);
  for (let sweep = 0; ; sweep += 1) {
    let rotated = false;
    for (let p = 0; p < size - 1; p += 1) {
      for (let q = p + 1; q < size; q += 1) {
        const off = a.get(p, q);
        const limit =
          Number.EPSILON *
          Math.sqrt(Math.abs(a.get(p, p))) *
          Math.sqrt(Math.abs(a.get(q, q)));
        if (off === 0 || Math.abs(off) <= limit) continue;
        rotated = true;
        const theta = (a.get(q, q) - a.get(p, p)) / (2 * off);
        const t =
          (theta < 0 ? -1 : 1) / (Math.abs(theta) + Math.hypot(theta, 1));
        const c = 1 / Math.hypot(t, 1);
        rotate(a, v, p, q, c, t * c);
      }
    }
    if (!rotated) break;
    // Rounding can keep a zero eigenvalue's row moving. What is left after
    // this many sweeps is at that level.
    if (sweep >= JACOBI_SWEEPS) break;
  }
  const order = Array.from({ length: size }, (_, index) => index).sort(
    (x, y) => a.get(y, y) - a.get(x, x),
  );
  const vectors = new Matrix(size, size);
  order.forEach((from, to) => {
    for (let row = 0; row < size; row += 1) {
      vectors.set(row, to, v.get(row, from));
    }
  });
  return {
    values: Float64Array.from(order, (index) => a.get(index, index)),
    vectors,
  };
}

function rotate(
  a: Matrix,
  v: Matrix,
  p: number,
  q: number,
  c: number,
  s: number,
): void {
  const size = a.rows;
  for (let k = 0; k < size; k += 1) {
    const x = a.get(k, p);
    const y = a.get(k, q);
    a.set(k, p, c * x - s * y);
    a.set(k, q, s * x + c * y);
  }
  for (let k = 0; k < size; k += 1) {
    const x = a.get(p, k);
    const y = a.get(q, k);
    a.set(p, k, c * x - s * y);
    a.set(q, k, s * x + c * y);
  }
  a.set(p, q, 0);
  a.set(q, p, 0);
  for (let k = 0; k < size; k += 1) {
    const x = v.get(k, p);
    const y = v.get(k, q);
    v.set(k, p, c * x - s * y);
    v.set(k, q, s * x + c * y);
  }
}
