// three 0.149 의 meshopt 디코더에는 타입 정의가 없다
declare module 'three/examples/jsm/libs/meshopt_decoder.module.js' {
  export const MeshoptDecoder: {
    supported: boolean;
    ready: Promise<void>;
    decodeVertexBuffer: (...args: unknown[]) => void;
    decodeIndexBuffer: (...args: unknown[]) => void;
    decodeIndexSequence: (...args: unknown[]) => void;
    decodeGltfBuffer: (...args: unknown[]) => void;
  };
}
