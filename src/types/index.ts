/**
 * Public Arc type barrel spanning parser IR, runtime protocol, spec vocabulary,
 * and value carriers.
 */

export { validateHostModuleSpec } from "../spec/validation.js";
export * from "./host-interaction.js";
export * from "./ir.js";
export type * from "./runtime.js";
export {
  catchSegKey,
  hookSegKey,
  invokeSegKey,
  mapMemberSegKey,
  nodeSegKey,
  qualifiedBriefSite,
} from "./runtime.js";
export type {
  ArcRefSpec,
  ArgsOfSpec,
  ArrayElementSpec,
  ArraySpec,
  ArtifactSpec,
  CellSpec,
  ChannelSpec,
  DialogCursorSpec,
  HostFieldSpec,
  HostModuleSpec,
  HostModuleSpecIssue,
  HostNamespaceSpec,
  HostOperationSpec,
  HostParameterSpec,
  HostValueSpec,
  IndexSpec,
  LocalCellSpec,
  NumberObserveAsConstraint,
  ObservableCellSpec,
  ReturnsOfSpec,
  ScalarSpec,
  StructFieldSpec,
  StructSpec,
  UnionSpec,
} from "./spec.js";
export type * from "./value.js";
export {
  classifyArtifactPath,
  classifyArtifactValue,
  isArtifactValue,
  isDialogCursorValue,
  isPrimitiveArrayValue,
  isPrimitiveValue,
  pathOfArtifactValue,
} from "./value.js";
