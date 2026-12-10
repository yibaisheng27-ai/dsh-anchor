/**
 * Graph retrieval for the memory store.
 *
 * HippoRAG showed that Personalized PageRank over a memory graph is a strong,
 * cheap stand-in for iterative multi-hop retrieval: seed nodes get the query
 * mass, then the walk spreads along weighted edges with a restart probability.
 * Compared with the previous 2-hop "max signal wins" BFS, PPR is normalized by
 * node degree and by total probability mass, so a hub node can no longer
 * dominate just because it has many edges.
 */

const DEFAULT_RESTART = 0.35;
const DEFAULT_ITERATIONS = 8;
const DEFAULT_MAX_NODES = 240;

/**
 * @param {Map<number, number>} seeds - node id -> seed score (>0)
 * @param {(id:number)=>Array<{id:number, weight:number}>} neighbors
 * @param {{restart?:number, iterations?:number, maxNodes?:number}} [options]
 * @returns {Map<number, number>} activation normalized so the maximum is 1
 */
export function personalizedPageRank(seeds, neighbors, options = {}) {
  const restart = Math.min(0.9, Math.max(0.05, Number(options.restart ?? DEFAULT_RESTART)));
  const iterations = Math.max(1, Math.min(30, Number(options.iterations ?? DEFAULT_ITERATIONS)));
  const maxNodes = Math.max(8, Math.min(2000, Number(options.maxNodes ?? DEFAULT_MAX_NODES)));

  const seedMass = new Map();
  let seedTotal = 0;
  for (const [id, value] of seeds) {
    const mass = Number(value);
    if (!Number.isFinite(mass) || mass <= 0) continue;
    seedMass.set(Number(id), mass);
    seedTotal += mass;
  }
  if (seedMass.size === 0 || seedTotal <= 0) return new Map();
  for (const [id, value] of seedMass) seedMass.set(id, value / seedTotal);

  // Collect the sub-graph reachable from the seeds (bounded).
  const adjacency = new Map();
  const visited = new Set(seedMass.keys());
  let frontier = [...seedMass.keys()];
  while (frontier.length > 0 && visited.size < maxNodes) {
    const next = [];
    for (const id of frontier) {
      const list = neighbors(id) ?? [];
      const clean = [];
      for (const edge of list) {
        const other = Number(edge?.id);
        const weight = Number(edge?.weight);
        if (!Number.isFinite(other) || other === id || !(weight > 0)) continue;
        clean.push({ id: other, weight });
        if (!visited.has(other) && visited.size < maxNodes) {
          visited.add(other);
          next.push(other);
        }
      }
      if (clean.length > 0) adjacency.set(id, clean);
    }
    frontier = next;
  }

  // Random walk with restart: r = restart * seed + (1 - restart) * P^T r
  let rank = new Map(seedMass);
  for (let iteration = 0; iteration < iterations; iteration += 1) {
    const next = new Map();
    for (const id of visited) next.set(id, restart * (seedMass.get(id) ?? 0));
    for (const [id, list] of adjacency) {
      const current = rank.get(id) ?? 0;
      if (current <= 0) continue;
      let total = 0;
      for (const edge of list) total += edge.weight;
      if (total <= 0) continue;
      const share = (1 - restart) * current;
      for (const edge of list) {
        next.set(edge.id, (next.get(edge.id) ?? 0) + (share * edge.weight) / total);
      }
    }
    rank = next;
  }

  let max = 0;
  for (const value of rank.values()) if (value > max) max = value;
  if (max <= 0) return new Map();
  const normalized = new Map();
  for (const [id, value] of rank) {
    if (value > 0) normalized.set(id, value / max);
  }
  return normalized;
}
