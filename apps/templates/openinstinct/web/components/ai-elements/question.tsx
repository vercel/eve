"use client";

import type {
  ChangeEvent,
  ComponentProps,
  HTMLAttributes,
  ReactNode,
  SubmitEvent,
} from "react";

import { Button } from "@web/components/ui/button";
import { Textarea } from "@web/components/ui/textarea";
import { cn } from "@web/components/class-names";
import { createContext, useContext, useMemo, useState } from "react";

interface QuestionValue {
  selectedValues: readonly string[];
  text: string;
}

export interface QuestionResponse {
  selectedValues: readonly string[];
  text?: string;
}

interface QuestionContextValue {
  disabled: boolean;
  selectedValues: readonly string[];
  setText: (text: string) => void;
  text: string;
  toggleValue: (value: string) => void;
}

const QuestionContext = createContext<QuestionContextValue | null>(null);

const useQuestion = () => {
  const context = useContext(QuestionContext);

  if (!context) {
    throw new Error("Question components must be used within Question");
  }

  return context;
};

export type QuestionProps = Omit<
  ComponentProps<"form">,
  "defaultValue" | "onSubmit"
> & {
  defaultValue?: QuestionValue;
  disabled?: boolean;
  onSubmit?: (
    response: QuestionResponse,
    event: SubmitEvent<HTMLFormElement>
  ) => void | Promise<void>;
};

const EMPTY_VALUE: QuestionValue = { selectedValues: [], text: "" };

export const Question = ({
  children,
  className,
  defaultValue = EMPTY_VALUE,
  disabled = false,
  onSubmit,
  ...props
}: QuestionProps) => {
  const [value, setValue] = useState(defaultValue);

  const contextValue = useMemo(
    () => ({
      disabled,
      selectedValues: value.selectedValues,
      setText: (text: string) => {
        setValue((current) => ({ ...current, text }));
      },
      text: value.text,
      toggleValue: (optionValue: string) => {
        setValue((current) => ({
          ...current,
          selectedValues: current.selectedValues.includes(optionValue)
            ? []
            : [optionValue],
        }));
      },
    }),
    [disabled, value]
  );

  const handleSubmit = async (event: SubmitEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (disabled) {
      return;
    }

    const text = value.text.trim();
    if (value.selectedValues.length === 0 && text.length === 0) {
      return;
    }

    await onSubmit?.(
      {
        selectedValues: value.selectedValues,
        text: text.length > 0 ? text : undefined,
      },
      event
    );
  };

  return (
    <QuestionContext.Provider value={contextValue}>
      <form
        className={cn(
          "space-y-4 rounded-lg border bg-background p-4",
          className
        )}
        onSubmit={(event) => {
          void handleSubmit(event);
        }}
        {...props}
      >
        {children}
      </form>
    </QuestionContext.Provider>
  );
};

export type QuestionPromptProps = HTMLAttributes<HTMLParagraphElement>;

export const QuestionPrompt = ({
  className,
  ...props
}: QuestionPromptProps) => (
  <p className={cn("font-medium text-sm", className)} {...props} />
);

export type QuestionDescriptionProps = HTMLAttributes<HTMLParagraphElement>;

export const QuestionDescription = ({
  className,
  ...props
}: QuestionDescriptionProps) => (
  <p className={cn("text-muted-foreground text-sm", className)} {...props} />
);

export type QuestionOptionsProps = HTMLAttributes<HTMLDivElement>;

export const QuestionOptions = ({
  className,
  ...props
}: QuestionOptionsProps) => (
  <div
    className={cn("flex flex-wrap gap-2", className)}
    role="radiogroup"
    {...props}
  />
);

export type QuestionOptionProps = Omit<
  ComponentProps<typeof Button>,
  "value"
> & {
  value: string;
};

export const QuestionOption = ({
  children,
  className,
  disabled,
  onClick,
  value,
  variant,
  ...props
}: QuestionOptionProps) => {
  const question = useQuestion();
  const isSelected = question.selectedValues.includes(value);

  return (
    <Button
      aria-checked={isSelected}
      className={cn("h-auto whitespace-normal", className)}
      disabled={question.disabled || disabled}
      onClick={(event) => {
        question.toggleValue(value);
        onClick?.(event);
      }}
      // oxlint-disable-next-line jsx-a11y/prefer-tag-over-role -- Styled Button options act as radios; native radio inputs cannot render this content.
      role="radio"
      type="button"
      variant={variant ?? (isSelected ? "default" : "outline")}
      {...props}
    >
      {children ?? value}
    </Button>
  );
};

export type QuestionInputProps = Omit<
  ComponentProps<typeof Textarea>,
  "defaultValue" | "value"
>;

export const QuestionInput = ({
  className,
  disabled,
  onChange,
  ...props
}: QuestionInputProps) => {
  const question = useQuestion();
  const handleChange = (event: ChangeEvent<HTMLTextAreaElement>) => {
    question.setText(event.currentTarget.value);
    onChange?.(event);
  };

  return (
    <Textarea
      className={cn("min-h-20", className)}
      disabled={question.disabled || disabled}
      onChange={handleChange}
      value={question.text}
      {...props}
    />
  );
};

export type QuestionActionsProps = HTMLAttributes<HTMLDivElement>;

export const QuestionActions = ({
  className,
  ...props
}: QuestionActionsProps) => (
  <div
    className={cn("flex items-center justify-end gap-2", className)}
    {...props}
  />
);

export type QuestionSubmitProps = ComponentProps<typeof Button> & {
  children?: ReactNode;
};

export const QuestionSubmit = ({
  children = "Submit",
  disabled,
  ...props
}: QuestionSubmitProps) => {
  const question = useQuestion();
  const hasResponse =
    question.selectedValues.length > 0 || question.text.trim().length > 0;

  return (
    <Button
      disabled={question.disabled || disabled === true || !hasResponse}
      type="submit"
      {...props}
    >
      {children}
    </Button>
  );
};
