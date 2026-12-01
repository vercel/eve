"use client";

import { ChevronRightIcon } from "lucide-react";
import type { HTMLAttributes, ReactNode } from "react";

import { Badge } from "@/components/ui/badge";
import { Collapsible, CollapsibleContent, CollapsibleTrigger } from "@/components/ui/collapsible";
import { cn } from "@/lib/utils";

type HttpMethod = "GET" | "POST" | "PUT" | "PATCH" | "DELETE";

export interface SchemaParameter {
  name: string;
  type: string;
  required?: boolean;
  description?: string;
  location?: "path" | "query" | "header";
}

export interface SchemaProperty {
  name: string;
  type: string;
  required?: boolean;
  description?: string;
  properties?: SchemaProperty[];
  items?: SchemaProperty;
}

const methodStyles: Record<HttpMethod, string> = {
  DELETE: "bg-red-100 text-red-700 dark:bg-red-900/30 dark:text-red-400",
  GET: "bg-green-100 text-green-700 dark:bg-green-900/30 dark:text-green-400",
  PATCH: "bg-yellow-100 text-yellow-700 dark:bg-yellow-900/30 dark:text-yellow-400",
  POST: "bg-blue-100 text-blue-700 dark:bg-blue-900/30 dark:text-blue-400",
  PUT: "bg-orange-100 text-orange-700 dark:bg-orange-900/30 dark:text-orange-400",
};

export type SchemaDisplayProps = HTMLAttributes<HTMLDivElement> & {
  method: HttpMethod;
  path: string;
  description?: string;
  parameters?: SchemaParameter[];
  requestBody?: SchemaProperty[];
  responseBody?: SchemaProperty[];
};

/**
 * One endpoint from an OpenAPI document: its method and path, then collapsible
 * parameters, request body, and response sections.
 */
export const SchemaDisplay = ({
  method,
  path,
  description,
  parameters,
  requestBody,
  responseBody,
  className,
  ...props
}: SchemaDisplayProps) => (
  <div className={cn("bg-background overflow-hidden rounded-lg border", className)} {...props}>
    <div className="flex items-center gap-3 border-b px-4 py-3">
      <Badge className={cn("font-mono text-xs", methodStyles[method])} variant="secondary">
        {method}
      </Badge>
      <PathLabel path={path} />
    </div>
    {description === undefined ? null : (
      <p className="text-muted-foreground border-b px-4 py-3 text-sm">{description}</p>
    )}
    <div className="divide-y">
      {parameters === undefined || parameters.length === 0 ? null : (
        <SchemaSection badge={parameters.length} divided title="Parameters">
          {parameters.map((parameter) => (
            <ParameterRow key={parameter.name} parameter={parameter} />
          ))}
        </SchemaSection>
      )}
      {requestBody === undefined || requestBody.length === 0 ? null : (
        <SchemaSection title="Request Body">
          {requestBody.map((property) => (
            <PropertyRow key={property.name} property={property} />
          ))}
        </SchemaSection>
      )}
      {responseBody === undefined || responseBody.length === 0 ? null : (
        <SchemaSection title="Response">
          {responseBody.map((property) => (
            <PropertyRow key={property.name} property={property} />
          ))}
        </SchemaSection>
      )}
    </div>
  </div>
);

/** Renders a path with its `{placeholders}` highlighted. */
function PathLabel({ path }: { readonly path: string }) {
  return (
    <span className="font-mono text-sm">
      {path.split(/(\{[^{}]+\})/).map((segment, index) =>
        segment.startsWith("{") && segment.endsWith("}") ? (
          <span className="text-blue-600 dark:text-blue-400" key={index}>
            {segment}
          </span>
        ) : (
          segment
        ),
      )}
    </span>
  );
}

/** One collapsible section of an endpoint's reference. */
function SchemaSection({
  badge,
  children,
  divided = false,
  title,
}: {
  /** A count shown at the right of the header. */
  readonly badge?: number;
  /** The section's rows. */
  readonly children: ReactNode;
  /** Whether to separate the rows with lines. */
  readonly divided?: boolean;
  /** The section title. */
  readonly title: string;
}) {
  return (
    <Collapsible>
      <CollapsibleTrigger className="group hover:bg-muted/50 flex w-full items-center gap-2 px-4 py-3 text-left transition-colors">
        <ChevronRightIcon className="text-muted-foreground size-4 shrink-0 transition-transform group-data-[state=open]:rotate-90" />
        <span className="text-sm font-medium">{title}</span>
        {badge === undefined ? null : (
          <Badge className="ml-auto text-xs" variant="secondary">
            {badge}
          </Badge>
        )}
      </CollapsibleTrigger>
      <CollapsibleContent>
        <div className={cn("border-t", divided && "divide-y")}>{children}</div>
      </CollapsibleContent>
    </Collapsible>
  );
}

/** A query, path, or header parameter. */
function ParameterRow({ parameter }: { readonly parameter: SchemaParameter }) {
  return (
    <div className="px-4 py-3 pl-10">
      <div className="flex items-center gap-2">
        <span className="font-mono text-sm">{parameter.name}</span>
        <Badge className="text-xs" variant="outline">
          {parameter.type}
        </Badge>
        {parameter.location === undefined ? null : (
          <Badge className="text-xs" variant="secondary">
            {parameter.location}
          </Badge>
        )}
        {parameter.required === true && (
          <span className="text-muted-foreground text-xs">required</span>
        )}
      </div>
      {parameter.description === undefined ? null : (
        <p className="text-muted-foreground mt-1 text-sm">{parameter.description}</p>
      )}
    </div>
  );
}

/** One property of a request or response body, recursive through nested objects. */
function PropertyRow({
  property,
  depth = 0,
}: {
  /** The property to show. */
  readonly property: SchemaProperty;
  /** How deeply the property is nested, for indentation. */
  readonly depth?: number;
}) {
  const hasChildren = property.properties !== undefined || property.items !== undefined;
  const paddingLeft = 40 + depth * 16;

  if (hasChildren) {
    return (
      <Collapsible defaultOpen={depth < 2}>
        <CollapsibleTrigger
          className="group hover:bg-muted/50 flex w-full items-center gap-2 py-3 text-left transition-colors"
          style={{ paddingLeft }}
        >
          <ChevronRightIcon className="text-muted-foreground size-4 shrink-0 transition-transform group-data-[state=open]:rotate-90" />
          <PropertyName property={property} />
        </CollapsibleTrigger>
        {property.description === undefined ? null : (
          <p
            className="text-muted-foreground pb-2 text-sm"
            style={{ paddingLeft: paddingLeft + 24 }}
          >
            {property.description}
          </p>
        )}
        <CollapsibleContent>
          <div className="divide-y border-t">
            {property.properties?.map((child) => (
              <PropertyRow key={child.name} depth={depth + 1} property={child} />
            ))}
            {property.items === undefined ? null : (
              <PropertyRow
                depth={depth + 1}
                property={{ ...property.items, name: `${property.name}[]` }}
              />
            )}
          </div>
        </CollapsibleContent>
      </Collapsible>
    );
  }

  return (
    <div className="py-3 pr-4" style={{ paddingLeft }}>
      <div className="flex items-center gap-2">
        {/* Spacer for alignment */}
        <span className="size-4" />
        <PropertyName property={property} />
      </div>
      {property.description === undefined ? null : (
        <p className="text-muted-foreground mt-1 pl-6 text-sm">{property.description}</p>
      )}
    </div>
  );
}

/** A property's name, type, and required marker. */
function PropertyName({ property }: { readonly property: SchemaProperty }) {
  return (
    <>
      <span className="font-mono text-sm">{property.name}</span>
      <Badge className="text-xs" variant="outline">
        {property.type}
      </Badge>
      {property.required === true && (
        <span className="text-muted-foreground text-xs">required</span>
      )}
    </>
  );
}
