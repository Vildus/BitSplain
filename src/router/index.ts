import { createRouter, createWebHashHistory } from 'vue-router'

const router = createRouter({
  history: createWebHashHistory(),
  routes: [
    {
      path: '/',
      name: 'loader',
      component: () => import('@/views/LoaderView.vue'),
    },
    {
      path: '/decode',
      name: 'decode',
      component: () => import('@/views/WorkbenchView.vue'),
    },
  ],
})

export default router
