import {cp,mkdir,rm,readFile} from 'node:fs/promises';
await rm('dist',{recursive:true,force:true});await mkdir('dist');await cp('src','dist',{recursive:true});await cp('data','dist/data',{recursive:true});await cp('design','dist/design',{recursive:true});await cp('ATTRIBUTION.md','dist/ATTRIBUTION.md');
for(const f of ['index.html','app.mjs','core.mjs','schema.mjs','schema-data.mjs','import.mjs','profile.mjs','profile-schema.mjs','taxonomy.mjs','taxonomy-data.mjs','style.css','tokens.css','gallery.html','gallery.mjs','gallery.css','widget.html','widget.mjs','discovery.mjs','storage.mjs','data/airports.json','data/airports.metadata.json','data/world.json','design/tokens.json','design/components.json','ATTRIBUTION.md'])await readFile('dist/'+f);
console.log('Static build complete: dist/');
