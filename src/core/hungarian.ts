/**
 * Exact O(n^3) Kuhn-Munkres (Hungarian) algorithm for global minimum-cost
 * one-to-one assignment on rectangular matrices (rows x cols).
 *
 * Used by MultiObjectTracker to optimally match existing tracks to incoming
 * detections without greedy order-dependent mismatches.
 */
export interface AssignmentPair {
  row: number;
  col: number;
  cost: number;
}

export interface AssignmentResult {
  matches: AssignmentPair[];
  unmatchedRows: number[];
  unmatchedCols: number[];
}

export const FORBIDDEN_ASSIGNMENT_COST = 1e6;

/**
 * Solves minimum-cost one-to-one assignment for an arbitrary R x C cost matrix.
 * Any matched pair whose cost is >= maxValidCost is rejected and moved to
 * unmatchedRows / unmatchedCols.
 */
export function solveHungarianAssignment(
  costMatrix: number[][],
  maxValidCost: number = FORBIDDEN_ASSIGNMENT_COST * 0.5,
  explicitNumCols?: number,
): AssignmentResult {
  const numRows = costMatrix.length;
  const numCols =
    numRows > 0 ? costMatrix[0].length : Math.max(0, explicitNumCols ?? 0);

  if (numRows === 0 || numCols === 0) {
    return {
      matches: [],
      unmatchedRows: Array.from({ length: numRows }, (_, i) => i),
      unmatchedCols: Array.from({ length: numCols }, (_, j) => j),
    };
  }

  // Pad rectangular matrix to square N x N with dummy high-cost entries
  const n = Math.max(numRows, numCols);
  const matrix: number[][] = Array.from({ length: n + 1 }, () =>
    new Array<number>(n + 1).fill(0),
  );

  for (let i = 0; i < n; i++) {
    for (let j = 0; j < n; j++) {
      if (i < numRows && j < numCols) {
        const val = costMatrix[i][j];
        matrix[i + 1][j + 1] = Number.isFinite(val)
          ? val
          : FORBIDDEN_ASSIGNMENT_COST;
      } else {
        matrix[i + 1][j + 1] = FORBIDDEN_ASSIGNMENT_COST;
      }
    }
  }

  // Standard 1-indexed Kuhn-Munkres / Jonker-Volgenant potential algorithm
  const u = new Float64Array(n + 1);
  const v = new Float64Array(n + 1);
  const p = new Int32Array(n + 1);
  const way = new Int32Array(n + 1);

  for (let i = 1; i <= n; i++) {
    p[0] = i;
    let j0 = 0;
    const minv = new Float64Array(n + 1).fill(Number.POSITIVE_INFINITY);
    const used = new Uint8Array(n + 1);

    do {
      used[j0] = 1;
      const i0 = p[j0];
      let delta = Number.POSITIVE_INFINITY;
      let j1 = 0;

      for (let j = 1; j <= n; j++) {
        if (used[j] === 0) {
          const cur = matrix[i0][j] - u[i0] - v[j];
          if (cur < minv[j]) {
            minv[j] = cur;
            way[j] = j0;
          }
          if (minv[j] < delta) {
            delta = minv[j];
            j1 = j;
          }
        }
      }

      for (let j = 0; j <= n; j++) {
        if (used[j] === 1) {
          u[p[j]] += delta;
          v[j] -= delta;
        } else {
          minv[j] -= delta;
        }
      }
      j0 = j1;
    } while (p[j0] !== 0);

    do {
      const j1 = way[j0];
      p[j0] = p[j1];
      j0 = j1;
    } while (j0 !== 0);
  }

  const rowToCol = new Int32Array(n + 1).fill(-1);
  for (let j = 1; j <= n; j++) {
    if (p[j] > 0) {
      rowToCol[p[j]] = j;
    }
  }

  const matches: AssignmentPair[] = [];
  const matchedRows = new Set<number>();
  const matchedCols = new Set<number>();

  for (let i = 1; i <= numRows; i++) {
    const col1 = rowToCol[i];
    if (col1 >= 1 && col1 <= numCols) {
      const r = i - 1;
      const c = col1 - 1;
      const cost = costMatrix[r][c];
      if (Number.isFinite(cost) && cost < maxValidCost) {
        matches.push({ row: r, col: c, cost });
        matchedRows.add(r);
        matchedCols.add(c);
      }
    }
  }

  const unmatchedRows: number[] = [];
  for (let r = 0; r < numRows; r++) {
    if (!matchedRows.has(r)) unmatchedRows.push(r);
  }

  const unmatchedCols: number[] = [];
  for (let c = 0; c < numCols; c++) {
    if (!matchedCols.has(c)) unmatchedCols.push(c);
  }

  return { matches, unmatchedRows, unmatchedCols };
}
