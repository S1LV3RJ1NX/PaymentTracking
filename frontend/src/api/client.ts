import axios from "axios";

export const api = axios.create({
  baseURL: "/api",
  headers: { "Content-Type": "application/json" },
});

api.interceptors.request.use((config) => {
  const token = localStorage.getItem("token");
  if (token) {
    config.headers.Authorization = `Bearer ${token}`;
  }
  return config;
});

api.interceptors.response.use(
  (response) => response,
  (error) => {
    // A failed login is a 401 too; let the login page show its own error instead of reloading.
    const isLoginAttempt = axios.isAxiosError(error) && error.config?.url === "/auth/login";
    if (axios.isAxiosError(error) && error.response?.status === 401 && !isLoginAttempt) {
      localStorage.removeItem("token");
      localStorage.removeItem("role");
      window.location.href = "/login";
    }
    return Promise.reject(error);
  },
);

export function getStoredRole(): "owner" | "ca" | null {
  return localStorage.getItem("role") as "owner" | "ca" | null;
}

export function isAuthenticated(): boolean {
  return !!localStorage.getItem("token");
}

export function logout(): void {
  localStorage.removeItem("token");
  localStorage.removeItem("role");
  window.location.href = "/login";
}
