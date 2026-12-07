const PAGE_SIZE = 1000

/**
 * Read every row of a query, `PAGE_SIZE` at a time. PostgREST caps responses
 * (1000 rows by default), so a single select silently truncates large sets.
 * The query must have a stable order for the pages to line up. Throws on error.
 */
export async function fetchAllPages<T>(
  fetchPage: (from: number, to: number) => PromiseLike<{ data: unknown[] | null; error: { message: string } | null }>
): Promise<T[]> {
  const rows: T[] = []
  for (let from = 0; ; from += PAGE_SIZE) {
    const { data, error } = await fetchPage(from, from + PAGE_SIZE - 1)
    if (error) throw new Error(error.message)
    rows.push(...((data ?? []) as T[]))
    if (!data || data.length < PAGE_SIZE) return rows
  }
}
