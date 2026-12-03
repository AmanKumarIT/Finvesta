import apiClient, { fetcher } from './apiClient';

// Use environment variable for API base URL, fallback to relative path
// In production with Vercel, we use rewrites so '/api' works
const api = apiClient;

// Helper to resolve image URLs (handles both Cloudinary and local storage)
export const getImageUrl = (url) => {
  if (!url) return '';
  if (url.startsWith('http://') || url.startsWith('https://')) return url;
  const backendUrl = import.meta.env.VITE_API_URL || '';
  return `${backendUrl}${url}`;
};

export { fetcher };
export default api;
