export function publicMongoJson(_doc: unknown, ret: Record<string, unknown>): Record<string, unknown> {
  delete ret._id;
  delete ret.__v;
  return ret;
}
