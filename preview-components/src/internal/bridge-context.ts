type ComponentFile = { data: ArrayBuffer; contentType: string };

export type BridgeContext = {
  artifact: {
    type: string;
    name: string;
    version: number;
    content?: unknown;
    file?: ComponentFile;
  };
  files?: Record<string, ComponentFile>;
  readOnly: boolean;
  locale: 'zh' | 'en';
  theme: 'light' | 'dark';
};
