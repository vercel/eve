import { cn } from "@web/components/class-names";
import { Label } from "@web/components/ui/label";

function FieldGroup({ className, ...props }: React.ComponentProps<"div">) {
  return (
    <div
      data-slot="field-group"
      className={cn(
        "group/field-group @container/field-group flex w-full flex-col gap-5 *:data-[slot=field-group]:gap-4",
        className
      )}
      {...props}
    />
  );
}

const fieldOrientations = {
  vertical: "flex-col *:w-full [&>.sr-only]:w-auto",
  horizontal: "flex-row items-center *:data-[slot=field-label]:flex-auto",
};

function Field({
  className,
  orientation = "vertical",
  ...props
}: React.ComponentProps<"fieldset"> & {
  orientation?: keyof typeof fieldOrientations;
}) {
  return (
    <fieldset
      data-slot="field"
      data-orientation={orientation}
      className={cn(
        "group/field flex w-full gap-2 data-[invalid=true]:text-destructive",
        fieldOrientations[orientation],
        className
      )}
      {...props}
    />
  );
}

function FieldLabel({
  className,
  ...props
}: React.ComponentProps<typeof Label>) {
  return (
    <Label
      data-slot="field-label"
      variant="field"
      className={className}
      {...props}
    />
  );
}

function FieldDescription({ className, ...props }: React.ComponentProps<"p">) {
  return (
    <p
      data-slot="field-description"
      className={cn(
        "type-supporting-body text-left text-muted-foreground group-has-data-horizontal/field:text-balance",
        "last:mt-0 nth-last-2:-mt-1",
        "[&>a]:underline [&>a]:underline-offset-4 [&>a:hover]:text-primary",
        className
      )}
      {...props}
    />
  );
}

function FieldError({
  className,
  children,
  errors,
  ...props
}: React.ComponentProps<"div"> & {
  errors?: ({ message?: string } | undefined)[];
}) {
  const content = children ?? errorContent(errors);

  if (!content) {
    return null;
  }

  return (
    <div
      role="alert"
      data-slot="field-error"
      className={cn("type-supporting-body text-destructive", className)}
      {...props}
    >
      {content}
    </div>
  );
}

function errorContent(
  errors: ({ message?: string } | undefined)[] | undefined
) {
  if (!errors?.length) {
    return null;
  }

  const uniqueErrors = [
    ...new Map(errors.map((error) => [error?.message, error])).values(),
  ];

  if (uniqueErrors.length === 1) {
    return uniqueErrors[0]?.message;
  }

  return (
    <ul className="ml-4 flex list-disc flex-col gap-1">
      {uniqueErrors.map(
        (error) =>
          error?.message && <li key={error.message}>{error.message}</li>
      )}
    </ul>
  );
}

export { Field, FieldDescription, FieldError, FieldGroup, FieldLabel };
