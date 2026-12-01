export interface CurrentVercelProject {
  readonly environment?: string;
  readonly projectId: string;
}

type VercelOidcProjectResolver = () =>
  | CurrentVercelProject
  | undefined
  | Promise<CurrentVercelProject | undefined>;

const projectResolvers = new WeakMap<Request, VercelOidcProjectResolver>();

export async function withVercelOidcProjectResolver<T>(
  input: {
    readonly request: Request;
    readonly resolveCurrentProject: VercelOidcProjectResolver;
  },
  callback: () => Promise<T> | T,
): Promise<T> {
  const previous = projectResolvers.get(input.request);
  projectResolvers.set(input.request, input.resolveCurrentProject);
  try {
    return await callback();
  } finally {
    if (previous === undefined) projectResolvers.delete(input.request);
    else projectResolvers.set(input.request, previous);
  }
}

export async function resolveVercelOidcCurrentProject(
  request: Request,
): Promise<CurrentVercelProject | undefined> {
  const resolver = projectResolvers.get(request);
  return resolver === undefined ? undefined : await resolver();
}
