/**
 * Fast Preview — apps for a draft.
 *
 * Apps are installed once per published release: their state is closed over by
 * every loader/action/section they register. Swapping the release for a draft
 * therefore re-resolves blocks but leaves every app on its published props, so
 * editing an app block (or a block it references) never shows in preview.
 *
 * This rebuilds, per draft version, the apps the draft changes, and hands back
 * their resolvers to layer over the draft-bound resolver. Only apps that export
 * `draftPreview = true` take part: rebuilding re-runs the app function, so an
 * app that writes module state would leak draft values into published traffic.
 */
import { type MergedAppRuntime, mergeRuntimes } from "../../blocks/app.ts";
import type { ReleaseResolver } from "../core/mod.ts";
import {
  type BaseContext,
  isResolvable,
  type Resolvable,
  type ResolverMap,
} from "../core/resolver.ts";

type Decofile = Record<string, unknown>;

export type DraftAppRuntime = Pick<
  MergedAppRuntime,
  "resolvers" | "resolvables"
>;

const isDraftPreviewApp = (resolvers: ResolverMap, value: unknown): boolean => {
  if (!isResolvable(value)) return false;
  const resolver = resolvers[value.__resolveType];
  return resolver?.type === "apps" && resolver.draftPreview === true;
};

const referencedKeys = (value: unknown, decofile: Decofile, out: string[]) => {
  if (Array.isArray(value)) {
    for (const item of value) referencedKeys(item, decofile, out);
    return;
  }
  if (typeof value !== "object" || value === null) return;
  for (const [key, inner] of Object.entries(value)) {
    if (
      key === "__resolveType" && typeof inner === "string" && inner in decofile
    ) {
      out.push(inner);
    } else {
      referencedKeys(inner, decofile, out);
    }
  }
};

export interface ChangedAppKeysOptions {
  published: Decofile;
  draft: Decofile;
  resolvers: ResolverMap;
}

/**
 * Keys of the draft's opted-in app blocks that differ from the published
 * release, either in their own props or in any block they reference,
 * transitively.
 */
export function changedAppKeys(
  { published, draft, resolvers }: ChangedAppKeysOptions,
): string[] {
  const appKeys = Object.keys(draft).filter((key) =>
    isDraftPreviewApp(resolvers, draft[key])
  );
  if (appKeys.length === 0) return [];

  const changed = new Set<string>();
  for (
    const key of new Set([...Object.keys(published), ...Object.keys(draft)])
  ) {
    if (JSON.stringify(published[key]) !== JSON.stringify(draft[key])) {
      changed.add(key);
    }
  }
  if (changed.size === 0) return [];

  const touchesChange = (key: string, seen: Set<string>): boolean => {
    if (changed.has(key)) return true;
    if (seen.has(key)) return false;
    seen.add(key);
    const refs: string[] = [];
    referencedKeys(draft[key], draft, refs);
    return refs.some((ref) => touchesChange(ref, seen));
  };

  return appKeys.filter((key) => touchesChange(key, new Set()));
}

export interface DraftAppRuntimeOptions<TContext extends BaseContext> {
  /** The installed (published) resolver; identifies the release apps were built from. */
  base: ReleaseResolver<TContext>;
  /** `base` bound to the draft release. */
  draftResolver: ReleaseResolver<TContext>;
  draft: Decofile;
  published: () => Promise<Decofile>;
  /** Request-free context, the same kind apps are installed with. */
  context: Omit<TContext, keyof BaseContext>;
}

// Keyed by the draft decofile object: the draft cache hands back the same
// object for a given version, so each version rebuilds its apps once.
const byDraft = new WeakMap<
  Decofile,
  { base: unknown; runtime: Promise<DraftAppRuntime | null> }
>();

interface DraftAppBuild {
  runtime: DraftAppRuntime | null;
  /** False when any app failed to rebuild: the result must not be cached. */
  complete: boolean;
}

// `appBlock.adapt` swallows its own errors into a runtime with an empty
// manifest name, so that counts as a failure too.
const isFallbackRuntime = (runtime: MergedAppRuntime) =>
  runtime.manifest?.name === "";

const buildDraftAppRuntime = async <TContext extends BaseContext>(
  { base, draftResolver, draft, published, context }: DraftAppRuntimeOptions<
    TContext
  >,
): Promise<DraftAppBuild> => {
  const keys = changedAppKeys({
    published: await published(),
    draft,
    resolvers: base.getResolvers(),
  });
  if (keys.length === 0) return { runtime: null, complete: true };

  const settled = await Promise.allSettled(
    keys.map((key) =>
      draftResolver.resolve<MergedAppRuntime | null>(
        draft[key] as Resolvable,
        context,
        { nullIfDangling: true, propagateOptions: true },
      )
    ),
  );

  const built: MergedAppRuntime[] = [];
  let complete = true;
  settled.forEach((result, index) => {
    if (result.status === "rejected") {
      complete = false;
      console.error(
        `[fast-preview] rebuilding draft app ${keys[index]} failed`,
        result.reason,
      );
    } else if (result.value && isFallbackRuntime(result.value)) {
      complete = false;
    } else if (result.value) {
      built.push(result.value);
    }
  });
  if (built.length === 0) return { runtime: null, complete };

  const { resolvers, resolvables = {} } = built.reduce(mergeRuntimes);
  return { runtime: { resolvers, resolvables }, complete };
};

/**
 * Resolvers and resolvables of the apps the draft changes, built against the
 * draft, or null when the draft changes no app. Apps that fail to rebuild are
 * left on their published state for this request and retried on the next one.
 */
export function draftAppRuntime<TContext extends BaseContext>(
  options: DraftAppRuntimeOptions<TContext>,
): Promise<DraftAppRuntime | null> {
  const cached = byDraft.get(options.draft);
  if (cached?.base === options.base) return cached.runtime;

  const forget = () => {
    if (byDraft.get(options.draft)?.runtime === runtime) {
      byDraft.delete(options.draft);
    }
  };
  const runtime: Promise<DraftAppRuntime | null> = buildDraftAppRuntime(options)
    .then(({ runtime, complete }) => {
      if (!complete) forget();
      return runtime;
    })
    .catch((err) => {
      console.error("[fast-preview] rebuilding draft apps failed", err);
      forget();
      return null;
    });
  byDraft.set(options.draft, { base: options.base, runtime });
  return runtime;
}
