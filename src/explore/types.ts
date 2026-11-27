export interface PostEvidence { id: string; content: string; createdAt: string }
export type ToolName = 'buscar_posts_semanticos' | 'buscar_posts_texto' | 'obtener_respuestas';
export interface ToolCall { id: string; name: string; input: unknown }
export type Content = { text: string } | { call: ToolCall } | { result: { id: string; posts: PostEvidence[]; known?: string[]; error?: string } };
export interface Message { role: 'user' | 'assistant'; content: Content[] }
export interface ModelReply { content: Content[] }
export interface ExploreOutput {
  tipo: 'explorar'; resumen: string | null; posts: PostEvidence[];
  afirmaciones: []; nota_propuesta?: never; aviso?: string;
}
export interface Model {
  converse(messages: Message[], signal: AbortSignal): Promise<ModelReply>;
}
export interface PostTools {
  execute(call: ToolCall, authorization: string, signal: AbortSignal): Promise<PostEvidence[]>;
}
export type Progress = (data: { fase: 'buscando' | 'pensando' | 'herramienta' | 'verificando' | 'finalizando'; herramienta?: ToolName }) => void;
export class ServiceError extends Error {
  constructor(public readonly status: number, public readonly code: string) { super(code); }
}
