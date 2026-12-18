import { Select as Primitive } from "radix-ui";
import { FiCheck, FiChevronDown } from "react-icons/fi";
import { cn } from "./utils";
import { FIELD } from "./input";
import { ITEM, POPUP } from "./popup";

export const Select = Primitive.Root;
export const SelectGroup = Primitive.Group;
export const SelectValue = Primitive.Value;

export function SelectTrigger({ className, children, ...props }: React.ComponentProps<typeof Primitive.Trigger>) {
  return (
    <Primitive.Trigger
      className={cn(
        FIELD,
        "group cursor-pointer justify-between gap-2 data-[placeholder]:text-nb-ink-soft data-[state=open]:border-nb-ink",
        className,
      )}
      {...props}
    >
      <span className="flex min-w-0 flex-1 items-center justify-between gap-2">{children}</span>
      <Primitive.Icon asChild>
        <FiChevronDown size={13} className="shrink-0 text-nb-ink-soft transition-transform group-data-[state=open]:rotate-180 group-data-[state=open]:text-nb-ink" />
      </Primitive.Icon>
    </Primitive.Trigger>
  );
}

export function SelectContent({ className, children, ...props }: React.ComponentProps<typeof Primitive.Content>) {
  return (
    <Primitive.Portal>
      <Primitive.Content
        position="popper"
        sideOffset={6}
        collisionPadding={8}
        className={cn(POPUP, "max-h-[var(--radix-select-content-available-height)] min-w-[var(--radix-select-trigger-width)] overflow-y-auto", className)}
        {...props}
      >
        <Primitive.Viewport className="p-1">{children}</Primitive.Viewport>
      </Primitive.Content>
    </Primitive.Portal>
  );
}

export function SelectLabel({ className, ...props }: React.ComponentProps<typeof Primitive.Label>) {
  return <Primitive.Label className={cn("px-2.5 pb-1 pt-1 text-[11px] font-[700] text-nb-ink-soft", className)} {...props} />;
}

export function SelectSeparator({ className, ...props }: React.ComponentProps<typeof Primitive.Separator>) {
  return <Primitive.Separator className={cn("my-1 h-px bg-nb-ink/10", className)} {...props} />;
}

export function SelectItem({
  className,
  children,
  leading,
  aside,
  disabled,
  ...props
}: React.ComponentProps<typeof Primitive.Item> & { leading?: React.ReactNode; aside?: React.ReactNode }) {
  return (
    <Primitive.Item
      disabled={disabled}
      className={cn(
        ITEM,
        disabled
          ? "justify-between pr-2.5 text-[12.5px] font-[500] text-nb-ink-soft/75 data-[disabled]:opacity-100"
          : aside
            ? "justify-between pr-8"
            : "pr-8",
        className,
      )}
      {...props}
    >
      <span className="flex min-w-0 items-center gap-1.5">
        {leading}
        <Primitive.ItemText>{children}</Primitive.ItemText>
      </span>
      {aside && <span className="shrink-0 text-[11px] font-[600] text-nb-ink-soft">{aside}</span>}
      {!disabled && (
        <Primitive.ItemIndicator className="absolute right-2.5 inline-flex">
          <FiCheck size={13} />
        </Primitive.ItemIndicator>
      )}
    </Primitive.Item>
  );
}
