import type { PaginationInfo } from "../api/client/models/PaginationInfo";

/** Fetch every page of a cursor-paginated endpoint. */
export async function fetchAllPages<T>(
  fetchPage: (
    cursor: string | undefined,
  ) => Promise<{ data: T[]; pagination?: PaginationInfo }>,
): Promise<T[]> {
  const all: T[] = [];
  let cursor: string | undefined;
  do {
    const response = await fetchPage(cursor);
    all.push(...response.data);
    cursor = response.pagination?.cursor;
  } while (cursor);
  return all;
}
