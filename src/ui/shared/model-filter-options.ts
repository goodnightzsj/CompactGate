import type { SelectOption } from "./CustomSelect.js";

/**
 * Effective response model filter choices shared by the analytics filter bars
 * and the logs advanced filters; `""` selects the unknown-model group. The
 * selected model stays visible when the current scope does not list it.
 */
export function modelFilterSelectOptions<T extends { model: string | null }>(
  modelOptions: ReadonlyArray<T> | undefined,
  selected: string | null | undefined,
  countOf: (option: T) => number,
  allCount?: number
): SelectOption[] {
  const options = modelOptions ?? [];
  const unknown = options.find((option) => option.model === null);
  const known = options.filter((option) => option.model !== null).map((option) => ({
    value: option.model as string,
    label: option.model as string,
    count: countOf(option)
  }));
  return [
    { value: "all", label: "全部响应模型", ...(allCount !== undefined ? { count: allCount } : {}) },
    ...known,
    ...(unknown || selected === null
      ? [{ value: "", label: "未识别模型", count: unknown ? countOf(unknown) : undefined }]
      : []),
    ...(typeof selected === "string" && selected !== "" && !known.some((option) => option.value === selected)
      ? [{ value: selected, label: selected, meta: "当前范围未出现" }]
      : [])
  ];
}
