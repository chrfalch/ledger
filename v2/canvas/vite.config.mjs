// The canvas server accepts only one extension per asset. Dependencies
// such as elk.bundled.js otherwise introduce dots in lazy chunk names.
export default {
  build: { rolldownOptions: { output: { chunkFileNames: 'assets/chunk-[hash].js' } } },
};
