import { Button, Text, UnstyledButton } from "@mantine/core";
import type { ComponentPropsWithoutRef } from "react";
import classes from "./SessionQuestionInbox.module.css";

/** One tab stop: pressing the summary performs the same action as the visible label. */
export function SessionQuestionAction({
	label,
	action,
	primary,
	loading,
	disabled,
	...props
}: ComponentPropsWithoutRef<"button"> & {
	label: string;
	action: string;
	primary?: boolean;
	loading?: boolean;
}) {
	return (
		<UnstyledButton
			{...props}
			className={classes.action}
			disabled={disabled || loading}
			aria-label={`${action} · ${label}`}
		>
			<Text component="span" size="sm" fw={primary ? 600 : undefined} truncate title={label}>
				{label}
			</Text>
			<Button
				component="span"
				size="xs"
				variant={primary ? undefined : "default"}
				loading={loading}
				disabled={disabled}
			>
				{action}
			</Button>
		</UnstyledButton>
	);
}
