/**
 * Agent Client Protocol (ACP) JSON-RPC 2.0 wire types used to talk to `agy acp`.
 */

export const ACP_PROTOCOL_VERSION = 1;

export type JsonRpcId = number | string;

export interface JsonRpcRequest {
	jsonrpc: "2.0";
	id: JsonRpcId;
	method: string;
	params?: unknown;
}

export interface JsonRpcNotification {
	jsonrpc: "2.0";
	method: string;
	params?: unknown;
}

export interface JsonRpcErrorObject {
	code: number;
	message: string;
	data?: unknown;
}

export interface JsonRpcResponse {
	jsonrpc: "2.0";
	id: JsonRpcId;
	result?: unknown;
	error?: JsonRpcErrorObject;
}

export interface AcpInitializeParams {
	protocolVersion: number;
	clientCapabilities?: Record<string, unknown>;
	clientInfo?: { name: string; version: string };
}

export interface AcpInitializeResult {
	protocolVersion: number;
	agentInfo?: { name?: string; title?: string; version?: string };
	agentCapabilities?: {
		loadSession?: boolean;
		promptCapabilities?: {
			image?: boolean;
			audio?: boolean;
			embeddedContext?: boolean;
		};
		mcpCapabilities?: {
			http?: boolean;
			sse?: boolean;
		};
		sessionCapabilities?: Record<string, unknown>;
	};
	authMethods?: unknown[];
	_meta?: Record<string, unknown>;
}

export interface AcpMcpHttpHeader {
	name: string;
	value: string;
}

export interface AcpMcpServerHttp {
	type: "http";
	name: string;
	url: string;
	headers: AcpMcpHttpHeader[];
}

export interface AcpConfigOptionValue {
	value: string;
	name?: string;
	description?: string;
}

export interface AcpConfigOption {
	id: string;
	name?: string;
	category?: string;
	type?: string;
	currentValue?: string;
	options?: AcpConfigOptionValue[];
}

export interface AcpSessionNewParams {
	cwd: string;
	mcpServers: AcpMcpServerHttp[];
	_meta?: Record<string, unknown>;
}

export interface AcpSessionNewResult {
	sessionId: string;
	configOptions?: AcpConfigOption[];
	modes?: unknown;
	_meta?: Record<string, unknown>;
}

export interface AcpSessionSetConfigOptionParams {
	sessionId: string;
	configId: string;
	value: string;
}

export interface AcpSessionSetConfigOptionResult {
	configOptions?: AcpConfigOption[];
}

export type AcpPromptContentBlock =
	| { type: "text"; text: string }
	| { type: "image"; data: string; mimeType: string; uri?: string };

export interface AcpSessionPromptParams {
	sessionId: string;
	prompt: AcpPromptContentBlock[];
}

export interface AcpSessionPromptResult {
	stopReason: string;
	usage?: {
		inputTokens?: number;
		outputTokens?: number;
		cachedReadTokens?: number;
		cachedWriteTokens?: number;
		totalTokens?: number;
		thoughtTokens?: number;
	};
}

export interface AcpSessionUpdateEnvelope {
	sessionId: string;
	update: AcpSessionUpdate;
}

export type AcpSessionUpdate =
	| {
			sessionUpdate: "agent_thought_chunk";
			content?: { type?: string; text?: string };
	  }
	| {
			sessionUpdate: "agent_message_chunk";
			content?: { type?: string; text?: string };
	  }
	| {
			sessionUpdate: "tool_call";
			toolCallId?: string;
			title?: string;
			kind?: string;
			status?: string;
			rawInput?: Record<string, unknown>;
	  }
	| {
			sessionUpdate: "tool_call_update";
			toolCallId?: string;
			title?: string;
			status?: string;
			rawInput?: Record<string, unknown>;
			rawOutput?: unknown;
	  }
	| {
			sessionUpdate: "usage_update";
			size?: number;
			used?: number;
			cost?: { amount?: number; currency?: string };
	  }
	| {
			sessionUpdate: "config_option_update";
			configOptions?: AcpConfigOption[];
	  };

export interface AcpPermissionOption {
	optionId: string;
	name?: string;
	kind?: string;
}

export interface AcpPermissionRequestParams {
	sessionId: string;
	toolCall?: {
		toolCallId?: string;
		title?: string;
		kind?: string;
		rawInput?: Record<string, unknown>;
	};
	options?: AcpPermissionOption[];
}
