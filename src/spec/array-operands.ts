import type { ProducerEvidence } from "./resolution.js";

/** Element producers supplied by the operands, independent of their positions. */
export function arrayMemberProducers(
  array: ProducerEvidence,
): ProducerEvidence[] {
  switch (array.kind) {
    case "concatenation":
      return [
        ...arrayMemberProducers(array.left),
        ...arrayMemberProducers(array.right),
      ];
    case "alternatives":
      return array.alternatives.flatMap(arrayMemberProducers);
    case "array":
      return array.elements;
    case "fact":
      if (array.fact.kind === "empty-array") return [];
      if (array.fact.kind === "array")
        return array.fact.elements.map((fact) => ({ kind: "fact", fact }));
      if (array.fact.kind === "site" && array.fact.spec.type === "array")
        return [
          {
            kind: "fact",
            fact: { kind: "site", spec: array.fact.spec.element },
          },
        ];
  }
  return [{ kind: "dynamic" }];
}
