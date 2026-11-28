/* Assembles the frontend modules, each defined in its own index.js. */
(function bootstrap(registry) {
  'use strict';
  const order = ["state","shared","http","feedback","locations","persistence","lifecycle","network","itinerary","standards","standardsEditor","standardsView","calendar","results","subscriptions","annual","analysis","assets","navigation","monthly","data","travel","shell"];
  const modules = Object.create(null);
  // Allocate stable interfaces first. Module callbacks run after assembly.
  for (const name of order) {
    if (!registry || !registry[name]) throw new Error('Missing frontend module ' + name);
    modules[name] = {};
  }
  for (const name of order) {
    const definition = registry[name];
    const dependencies = Object.create(null);
    for (const required of definition.dependencies) {
      if (!modules[required]) throw new Error(name + ' depends on an unregistered module ' + required);
      dependencies[required] = modules[required];
    }
    definition.create(dependencies, modules[name]);
  }
  window.BudgetApp = Object.freeze({ modules, state: modules.state.state });
  modules.lifecycle.start();
  document.addEventListener('DOMContentLoaded', modules.shell.init);
})(window.BudgetModules);
