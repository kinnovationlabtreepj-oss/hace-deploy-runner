import { z } from "zod";
import { sha } from "../github/git_primitives.ts";

export const projectRef = z.string().regex(/^[a-z]{20}$/);
export const functionSlug = z.string().regex(/^[a-z][a-z0-9-]{0,47}$/);
export const environment = z.enum(["test", "use"]);
export const edgeTarget = z.strictObject({
  project_ref: projectRef,
  slug: functionSlug,
});
export type EdgeTarget = z.infer<typeof edgeTarget>;

export const sourceDirectory = z.templateLiteral([
  "supabase/functions/",
  functionSlug,
]);
const featureFile = z.string().regex(/^[a-z][a-z0-9_]{0,39}\.feature\.ts$/)
  .refine((name) =>
    !/auth|credential|secret|password|session|token|key|permission|security|middleware|config|policy|acl|login|oauth|cert|deploy/i
      .test(name)
  );
export const releaseTargets = z.strictObject({
  test: edgeTarget,
  use: edgeTarget,
  source_slug: functionSlug,
  feature_file: featureFile,
  management_commit: sha,
}).refine(({ test, use }) =>
  test.project_ref !== use.project_ref || test.slug !== use.slug
);
export type ReleaseTargets = z.infer<typeof releaseTargets>;

export function sourcePath(slug: string) {
  return "supabase/functions/" + slug;
}

export function validFeatureSource(text: string) {
  return /^export const [A-Za-z][A-Za-z0-9_]{0,39} = "[A-Za-z0-9 _.:!\-]{1,64}";\n$/
    .test(text);
}
