/** Image modules are inlined by the client build as data URLs. */
declare module '*.png' {
  const source: string
  export default source
}
