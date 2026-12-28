// Cheerio 1.x selectors still use the node guards that domutils 4 stopped re-exporting.
export * from 'domutils-core';
export { isTag, isCDATA, isText, isComment, isDirective, isDocument, hasChildren } from 'domhandler';
