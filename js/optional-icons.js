// Keep optional third-party styling off the startup path until it has loaded.
const icons=document.getElementById('optional-icon-css');
if(icons.sheet)icons.media='all';
else icons.addEventListener('load',()=>{icons.media='all';},{once:true});
