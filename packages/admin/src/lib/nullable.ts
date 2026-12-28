/** `T | null` for imported API types: a generic alias keeps lint (which cannot resolve cross-package types) from judging the union. */
export type Nullable<T> = T | null;
