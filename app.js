"use strict";

(() => {
    const STORAGE_KEY = "spkBeasiswa.ahpTopsis.v1";
    const STORAGE_VERSION = 2;
    const PBKDF2_ITERATIONS = 150000;
    const SESSION_KEY = "spkBeasiswa.demoSession";
    const CLOUD_CONFIG = window.APP_SUPABASE_CONFIG ?? {};
    const CLOUD_MODE = Boolean(CLOUD_CONFIG.url || CLOUD_CONFIG.publishableKey);
    let supabaseClient = null;
    let cloudInitError = "";
    if (CLOUD_MODE) {
        if (!CLOUD_CONFIG.url || !CLOUD_CONFIG.publishableKey) {
            cloudInitError = "URL Supabase dan publishable key harus diisi di supabase-config.js.";
        } else if (!window.supabase?.createClient) {
            cloudInitError = "Library Supabase tidak termuat. Periksa koneksi internet atau CDN.";
        } else {
            try {
                supabaseClient = window.supabase.createClient(CLOUD_CONFIG.url, CLOUD_CONFIG.publishableKey);
            } catch (error) {
                cloudInitError = `Konfigurasi Supabase tidak valid: ${error.message}`;
            }
        }
    }
    const RI_VALUES = { 2: 0, 3: 0.58, 4: 0.9, 5: 1.12, 6: 1.24, 7: 1.32, 8: 1.41, 9: 1.45, 10: 1.49 };
    const SAATY_VALUES = [1 / 9, 1 / 8, 1 / 7, 1 / 6, 1 / 5, 1 / 4, 1 / 3, 1 / 2, 1, 2, 3, 4, 5, 6, 7, 8, 9];
    const ADMIN_NAV_ITEMS = [
        ["dashboard", "Ringkasan"],
        ["criteria", "Kriteria"],
        ["applicants", "Calon Penerima"],
        ["weights", "Bobot AHP"],
        ["results", "Hasil TOPSIS"]
    ];
    const STUDENT_NAV_ITEMS = [
        ["student", "Dashboard Saya"],
        ["student-application", "Pengajuan Saya"]
    ];
    const APPLICANT_STATUSES = ["submitted", "revision", "verified", "selected", "rejected"];
    const STATUS_LABELS = {
        submitted: "Menunggu verifikasi",
        revision: "Perlu perbaikan",
        verified: "Terverifikasi",
        selected: "Direkomendasikan",
        rejected: "Tidak lolos"
    };
    const INITIAL_STATE = {
        version: STORAGE_VERSION,
        nextId: 5,
        quota: 3,
        criteria: [
            { id: 1, code: "C1", name: "IPK", type: "benefit" },
            { id: 2, code: "C2", name: "Penghasilan orang tua", type: "cost" },
            { id: 3, code: "C3", name: "Jumlah tanggungan keluarga", type: "benefit" },
            { id: 4, code: "C4", name: "Prestasi non-akademik", type: "benefit" }
        ],
        comparisons: { "1:2": 1, "1:3": 1, "1:4": 1, "2:3": 1, "2:4": 1, "3:4": 1 },
        applicants: [],
        users: []
    };

    const app = document.getElementById("app");
    const navigation = document.getElementById("navigation");
    const toast = document.getElementById("toast");
    const importInput = document.getElementById("import-file");
    let activePage = [...ADMIN_NAV_ITEMS, ...STUDENT_NAV_ITEMS].some(([key]) => key === window.location.hash.slice(1))
        ? window.location.hash.slice(1)
        : "dashboard";
    let authView = "login";
    let editingApplicantId = null;
    let toastTimer = null;
    let state;
    let cloudProfile = null;
    let cloudLoading = false;
    let cloudLoadError = "";
    let storageError = "";
    let persistenceWarning = "";
    let persistentStorageAvailable = true;

    function clone(value) {
        return JSON.parse(JSON.stringify(value));
    }

    function escapeHtml(value) {
        return String(value ?? "").replace(/[&<>"']/g, (character) => ({
            "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;"
        })[character]);
    }

    function formatNumber(value, digits = 2) {
        return new Intl.NumberFormat("id-ID", {
            minimumFractionDigits: 0,
            maximumFractionDigits: digits
        }).format(value);
    }

    function formatPercent(value) {
        return `${formatNumber(value * 100, 2)}%`;
    }

    function currentUser() {
        if (CLOUD_MODE) return cloudProfile;
        try {
            const session = JSON.parse(sessionStorage.getItem(SESSION_KEY) ?? "null");
            return state?.users.find((user) => user.id === session?.userId) ?? null;
        } catch {
            return null;
        }
    }

    function navigationFor(user = currentUser()) {
        return user?.role === "admin" ? ADMIN_NAV_ITEMS : user?.role === "student" ? STUDENT_NAV_ITEMS : [];
    }

    function randomHex(byteCount) {
        const bytes = crypto.getRandomValues(new Uint8Array(byteCount));
        return Array.from(bytes, (byte) => byte.toString(16).padStart(2, "0")).join("");
    }

    function hexToBytes(hex) {
        return Uint8Array.from(hex.match(/.{2}/g), (byte) => Number.parseInt(byte, 16));
    }

    async function hashPassword(password, salt) {
        if (!crypto.subtle) throw new Error("Peramban ini tidak mendukung penyimpanan kata sandi demo. Gunakan Chrome atau Edge terbaru.");
        const key = await crypto.subtle.importKey(
            "raw",
            new TextEncoder().encode(password),
            "PBKDF2",
            false,
            ["deriveBits"]
        );
        const result = await crypto.subtle.deriveBits({
            name: "PBKDF2",
            salt: hexToBytes(salt),
            iterations: PBKDF2_ITERATIONS,
            hash: "SHA-256"
        }, key, 256);
        return Array.from(new Uint8Array(result), (byte) => byte.toString(16).padStart(2, "0")).join("");
    }

    function validateUsername(username) {
        const normalized = username.trim().toLowerCase();
        if (!/^[a-z0-9._-]{3,32}$/.test(normalized)) {
            throw new Error("Username 3–32 karakter; gunakan huruf, angka, titik, garis bawah, atau tanda hubung.");
        }
        if (state.users.some((user) => user.username.toLowerCase() === normalized)) {
            throw new Error("Username sudah digunakan.");
        }
        return normalized;
    }

    async function createAccount({ username, name, password, role, studentId = "", program = "" }) {
        const salt = randomHex(16);
        const account = {
            id: randomHex(16),
            username,
            name,
            role,
            salt,
            passwordHash: await hashPassword(password, salt)
        };
        if (role === "student") Object.assign(account, { studentId, program });
        const next = clone(state);
        next.users.push(account);
        commit(next, role === "admin" ? "Akun admin berhasil dibuat." : "Akun mahasiswa berhasil dibuat.");
        if (state.users.some((user) => user.id === account.id)) {
            sessionStorage.setItem(SESSION_KEY, JSON.stringify({ userId: account.id }));
            activePage = role === "admin" ? "dashboard" : "student";
            window.history.replaceState(null, "", `#${activePage}`);
            authView = "login";
            render();
        }
    }

    async function handleLogin(form) {
        const formData = new FormData(form);
        if (CLOUD_MODE) {
            const email = String(formData.get("email") ?? "").trim().toLowerCase();
            const password = String(formData.get("password") ?? "");
            const { error } = await supabaseClient.auth.signInWithPassword({ email, password });
            if (error) throw new Error(error.message);
            try {
                await refreshCloudState();
            } catch (error) {
                cloudLoadError = error.message;
                render();
                throw error;
            }
            activePage = cloudProfile.role === "admin" ? "dashboard" : "student";
            window.history.replaceState(null, "", `#${activePage}`);
            render();
            showToast(`Selamat datang, ${cloudProfile.name}.`);
            return;
        }
        const username = String(formData.get("username") ?? "").trim().toLowerCase();
        const password = String(formData.get("password") ?? "");
        const user = state.users.find((account) => account.username.toLowerCase() === username);
        if (!user || await hashPassword(password, user.salt) !== user.passwordHash) {
            throw new Error("Username atau kata sandi tidak cocok.");
        }
        sessionStorage.setItem(SESSION_KEY, JSON.stringify({ userId: user.id }));
        activePage = user.role === "admin" ? "dashboard" : "student";
        window.history.replaceState(null, "", `#${activePage}`);
        render();
        showToast(`Selamat datang, ${user.name}.`);
    }

    async function logout() {
        if (CLOUD_MODE) {
            if (supabaseClient) {
                const { error } = await supabaseClient.auth.signOut();
                if (error) throw new Error(error.message);
            }
            cloudProfile = null;
            state = freshState();
        }
        sessionStorage.removeItem(SESSION_KEY);
        authView = "login";
        activePage = "dashboard";
        render();
    }

    function freshState() {
        return clone(INITIAL_STATE);
    }

    function validateState(candidate) {
        if (!candidate || candidate.version !== STORAGE_VERSION ||
            !Array.isArray(candidate.criteria) || candidate.criteria.length < 1 ||
            candidate.criteria.length > 10 || !Array.isArray(candidate.applicants) ||
            !candidate.comparisons || typeof candidate.comparisons !== "object" ||
            !Array.isArray(candidate.users)) {
            throw new Error("Struktur cadangan tidak sesuai atau jumlah kriteria tidak valid.");
        }

        const userIds = new Set();
        if (!CLOUD_MODE) {
            const usernames = new Set();
            let adminCount = 0;
            for (const user of candidate.users) {
                if (!user || typeof user !== "object") throw new Error("Data akun pada penyimpanan tidak valid.");
                const username = String(user.username ?? "").trim().toLowerCase();
                if (typeof user.id !== "string" || user.id.length < 16 || user.id.length > 64 ||
                    !/^[a-z0-9._-]{3,32}$/.test(username) ||
                    !String(user.name ?? "").trim() || String(user.name).length > 120 ||
                    !["admin", "student"].includes(user.role) ||
                    !/^[a-f0-9]{32}$/.test(String(user.salt ?? "")) ||
                    !/^[a-f0-9]{64}$/.test(String(user.passwordHash ?? "")) ||
                    userIds.has(user.id) || usernames.has(username)) {
                    throw new Error("Data akun pada penyimpanan tidak valid.");
                }
                if (user.role === "student" &&
                    (!String(user.studentId ?? "").trim() || String(user.studentId).length > 40 ||
                        !String(user.program ?? "").trim() || String(user.program).length > 120)) {
                    throw new Error("Profil mahasiswa pada penyimpanan tidak lengkap.");
                }
                if (user.role === "admin") adminCount++;
                userIds.add(user.id);
                usernames.add(username);
            }
            if (adminCount > 1) throw new Error("Mode demo lokal hanya mendukung satu akun admin.");
        }

        const ids = new Set();
        const codes = new Set();
        for (const criterion of candidate.criteria) {
            const code = String(criterion.code ?? "").trim().toUpperCase();
            const name = String(criterion.name ?? "").trim();
            if (!Number.isInteger(criterion.id) || criterion.id < 1 ||
                !code || code.length > 20 || !name || name.length > 120 ||
                !["benefit", "cost"].includes(criterion.type) ||
                ids.has(criterion.id) || codes.has(code)) {
                throw new Error("Data kriteria pada cadangan tidak valid.");
            }
            ids.add(criterion.id);
            codes.add(code);
        }

        for (let i = 0; i < candidate.criteria.length; i++) {
            for (let j = i + 1; j < candidate.criteria.length; j++) {
                const key = pairKey(candidate.criteria[i].id, candidate.criteria[j].id);
                if (!isSaatyValue(Number(candidate.comparisons[key]))) {
                    throw new Error("Perbandingan AHP pada cadangan tidak lengkap atau tidak valid.");
                }
            }
        }

        const applicantIds = new Set();
        const applicantCodes = new Set();
        const linkedUserIds = new Set();
        for (const applicant of candidate.applicants) {
            const code = String(applicant.code ?? "").trim().toUpperCase();
            const name = String(applicant.name ?? "").trim();
            if (!Number.isInteger(applicant.id) || applicant.id < 1 ||
                !code || code.length > 40 || !name || name.length > 120 ||
                String(applicant.program ?? "").length > 120 ||
                !applicant.scores || typeof applicant.scores !== "object" ||
                !APPLICANT_STATUSES.includes(applicant.status) ||
                String(applicant.feedback ?? "").length > 500 ||
                (!CLOUD_MODE && applicant.userId !== null && applicant.userId !== undefined && !userIds.has(applicant.userId)) ||
                (CLOUD_MODE && applicant.userId !== null && applicant.userId !== undefined && typeof applicant.userId !== "string") ||
                applicantIds.has(applicant.id) || applicantCodes.has(code)) {
                throw new Error("Data calon pada cadangan tidak valid atau memiliki kode ganda.");
            }
            if (applicant.userId) {
                if (!CLOUD_MODE) {
                    const linkedUser = candidate.users.find((user) => user.id === applicant.userId);
                    if (!linkedUser || linkedUser.role !== "student") {
                        throw new Error("Setiap pengajuan harus terhubung ke akun mahasiswa yang berbeda.");
                    }
                }
                if (linkedUserIds.has(applicant.userId)) throw new Error("Setiap pengajuan harus terhubung ke akun mahasiswa yang berbeda.");
                linkedUserIds.add(applicant.userId);
            }
            applicantIds.add(applicant.id);
            applicantCodes.add(code);
            for (const criterion of candidate.criteria) {
                const score = applicant.scores[criterion.id];
                if (score !== null && (!Number.isFinite(score) || score < 0)) {
                    throw new Error("Nilai kriteria pada cadangan harus berupa angka nol atau lebih.");
                }
            }
        }

        if (!Number.isInteger(candidate.nextId) || candidate.nextId < 1) {
            throw new Error("Nomor data berikutnya pada cadangan tidak valid.");
        }
        const highestId = Math.max(0, ...candidate.criteria.map((item) => item.id), ...candidate.applicants.map((item) => item.id));
        if (candidate.nextId <= highestId) throw new Error("Nomor data berikutnya bertabrakan dengan data yang sudah ada.");
        candidate.quota = Number.isInteger(candidate.quota) ? Math.min(500, Math.max(1, candidate.quota)) : 3;
        return candidate;
    }

    function migrateState(candidate) {
        if (candidate?.version === 1) {
            const migrated = {
                ...candidate,
                version: STORAGE_VERSION,
                users: Array.isArray(candidate.users) ? candidate.users : [],
                applicants: (candidate.applicants ?? []).map((applicant) => ({
                    ...applicant,
                    userId: applicant.userId ?? null,
                    status: applicant.status ?? (applicant.userId ? "submitted" : "verified"),
                    feedback: applicant.feedback ?? ""
                }))
            };
            return validateState(migrated);
        }
        return validateState(candidate);
    }

    function loadState() {
        let raw;
        try {
            raw = localStorage.getItem(STORAGE_KEY);
        } catch {
            persistentStorageAvailable = false;
            persistenceWarning = "Browser tidak mengizinkan penyimpanan lokal. Data hanya ada selama tab terbuka; ekspor cadangan sebelum menutupnya.";
            return freshState();
        }
        if (raw === null) return freshState();
        try {
            const parsed = JSON.parse(raw);
            const loaded = migrateState(parsed);
            if (loaded.version !== Number(parsed.version)) {
                persistState(loaded);
            }
            return loaded;
        } catch (error) {
            storageError = `Data tersimpan tidak dapat dibaca: ${error.message}`;
            return freshState();
        }
    }

    function applicantFromDatabase(row) {
        return {
            id: Number(row.id),
            code: row.applicant_code,
            name: row.full_name,
            program: row.program ?? "",
            scores: row.scores ?? {},
            userId: row.user_id,
            status: row.status,
            feedback: row.feedback ?? "",
            rank: row.rank === null ? null : Number(row.rank),
            preference: row.preference === null ? null : Number(row.preference)
        };
    }

    function applicantForDatabase(applicant) {
        return {
            id: applicant.id,
            applicant_code: applicant.code,
            full_name: applicant.name,
            program: applicant.program ?? "",
            user_id: applicant.userId ?? null,
            scores: applicant.scores,
            status: applicant.status,
            feedback: applicant.feedback ?? "",
            rank: applicant.rank ?? null,
            preference: applicant.preference ?? null
        };
    }

    async function refreshCloudState() {
        cloudProfile = null;
        const { data: sessionData, error: sessionError } = await supabaseClient.auth.getSession();
        if (sessionError) throw new Error(sessionError.message);
        const authUser = sessionData.session?.user;
        if (!authUser) {
            cloudProfile = null;
            state = freshState();
            return;
        }

        const [profileResult, settingsResult, applicantsResult] = await Promise.all([
            supabaseClient.from("profiles")
                .select("id,email,full_name,student_id,program,role")
                .eq("id", authUser.id)
                .single(),
            supabaseClient.from("app_settings")
                .select("config")
                .eq("id", 1)
                .single(),
            supabaseClient.from("applicants")
                .select("id,applicant_code,full_name,program,user_id,scores,status,feedback,rank,preference")
                .order("id")
        ]);
        if (profileResult.error) throw new Error(`Profil akun tidak dapat dibaca: ${profileResult.error.message}`);
        if (settingsResult.error) throw new Error(`Pengaturan seleksi tidak dapat dibaca: ${settingsResult.error.message}`);
        if (applicantsResult.error) throw new Error(`Data pendaftar tidak dapat dibaca: ${applicantsResult.error.message}`);

        const profile = profileResult.data;
        if (!["admin", "student"].includes(profile.role)) throw new Error("Peran akun tidak valid.");
        cloudProfile = {
            id: profile.id,
            email: profile.email,
            name: profile.full_name,
            studentId: profile.student_id ?? "",
            program: profile.program ?? "",
            role: profile.role
        };
        const config = settingsResult.data.config;
        const applicants = applicantsResult.data.map(applicantFromDatabase);
        const highestApplicantId = Math.max(0, ...applicants.map((applicant) => applicant.id));
        state = migrateState({
            ...config,
            version: STORAGE_VERSION,
            nextId: Math.max(Number(config.nextId) || 5, highestApplicantId + 1),
            applicants,
            users: []
        });
    }

    async function initializeApp() {
        if (!CLOUD_MODE) {
            state = loadState();
            render();
            return;
        }
        state = freshState();
        cloudLoading = true;
        cloudLoadError = "";
        render();
        if (cloudInitError) {
            cloudLoadError = cloudInitError;
            cloudLoading = false;
            render();
            return;
        }
        try {
            await refreshCloudState();
        } catch (error) {
            cloudLoadError = error.message;
        } finally {
            cloudLoading = false;
            render();
        }
    }

    function pairKey(firstId, secondId) {
        const a = Math.min(Number(firstId), Number(secondId));
        const b = Math.max(Number(firstId), Number(secondId));
        return `${a}:${b}`;
    }

    function isSaatyValue(value) {
        return Number.isFinite(value) && SAATY_VALUES.some((allowed) => Math.abs(value - allowed) < 1e-7);
    }

    function showToast(message, isError = false) {
        toast.textContent = message;
        toast.classList.toggle("toast-error", isError);
        toast.classList.add("visible");
        window.clearTimeout(toastTimer);
        toastTimer = window.setTimeout(() => toast.classList.remove("visible"), 3600);
    }

    function navigate(page) {
        if (!navigationFor().some(([key]) => key === page)) return;
        activePage = page;
        editingApplicantId = null;
        if (window.location.hash !== `#${page}`) window.history.pushState(null, "", `#${page}`);
        render();
    }

    function commit(nextState, message) {
        if (CLOUD_MODE) return commitCloud(nextState, message);
        try {
            validateState(nextState);
            const saved = persistState(nextState);
            state = nextState;
            storageError = "";
            render();
            showToast(saved ? message : persistenceWarning, !saved);
        } catch (error) {
            showToast(`Data belum tersimpan: ${error.message}`, true);
        }
    }

    async function commitCloud(nextState, message) {
        try {
            validateState(nextState);
            const user = currentUser();
            if (!user) throw new Error("Sesi login berakhir. Masuk kembali sebelum menyimpan data.");

            if (user.role === "admin") {
                for (const applicant of nextState.applicants) {
                    applicant.rank = null;
                    applicant.preference = null;
                }
                let rankingWarning = "";
                try {
                    const ahp = getAHP(nextState.criteria, nextState.comparisons);
                    const eligible = nextState.applicants.filter((applicant) =>
                        applicant.status === "verified" || applicant.status === "selected");
                    const ranking = getTopsis(nextState.criteria, eligible, ahp.weights).rankings;
                    for (const item of ranking) {
                        const applicant = nextState.applicants.find((candidate) => candidate.id === item.id);
                        applicant.rank = item.rank;
                        applicant.preference = item.preference;
                    }
                } catch (error) {
                    rankingWarning = error.message;
                }

                const previousById = new Map(state.applicants.map((applicant) => [applicant.id, applicant]));
                const nextById = new Map(nextState.applicants.map((applicant) => [applicant.id, applicant]));
                const deletedIds = [...previousById.keys()].filter((id) => !nextById.has(id));
                const changedApplicants = nextState.applicants
                    .filter((applicant) => {
                        const previous = previousById.get(applicant.id);
                        return !previous || JSON.stringify(applicantForDatabase(previous)) !==
                            JSON.stringify(applicantForDatabase(applicant));
                    })
                    .map((applicant) => {
                        const row = applicantForDatabase(applicant);
                        if (!previousById.has(applicant.id)) delete row.id;
                        return row;
                    });
                const config = {
                    version: STORAGE_VERSION,
                    nextId: nextState.nextId,
                    quota: nextState.quota,
                    criteria: nextState.criteria,
                    comparisons: nextState.comparisons
                };
                const { error } = await supabaseClient.rpc("admin_save_state", {
                    p_config: config,
                    p_applicants: changedApplicants,
                    p_delete_ids: deletedIds
                });
                if (error) throw new Error(error.message);
                state = nextState;
                try {
                    await refreshCloudState();
                } catch (error) {
                    cloudLoadError = `Data berhasil disimpan, tetapi tidak dapat dimuat ulang: ${error.message}`;
                    render();
                    showToast(cloudLoadError, true);
                    return false;
                }
                render();
                showToast(rankingWarning ? `${message} Peringkat belum tersedia: ${rankingWarning}` : message, Boolean(rankingWarning));
                return true;
            }

            const existing = state.applicants.find((applicant) => applicant.userId === user.id);
            const nextApplication = nextState.applicants.find((applicant) => applicant.userId === user.id);
            if (!nextApplication) throw new Error("Pengajuan mahasiswa tidak ditemukan untuk disimpan.");
            const row = applicantForDatabase(nextApplication);
            if (existing) {
                delete row.id;
                const { error } = await supabaseClient.from("applicants")
                    .update(row)
                    .eq("id", existing.id);
                if (error) throw new Error(error.message);
            } else {
                delete row.id;
                const { error } = await supabaseClient.from("applicants").insert(row);
                if (error) throw new Error(error.message);
            }
            try {
                await refreshCloudState();
            } catch (error) {
                cloudLoadError = `Pengajuan tersimpan, tetapi status terbaru tidak dapat dimuat: ${error.message}`;
                render();
                showToast(cloudLoadError, true);
                return false;
            }
            render();
            showToast(message);
            return true;
        } catch (error) {
            showToast(`Data belum tersimpan: ${error.message}`, true);
            return false;
        }
    }

    function persistState(nextState) {
        if (!persistentStorageAvailable) return false;
        try {
            localStorage.setItem(STORAGE_KEY, JSON.stringify(nextState));
            return true;
        } catch {
            persistentStorageAvailable = false;
            persistenceWarning = "Penyimpanan browser penuh atau diblokir. Data hanya ada selama tab terbuka; ekspor cadangan sebelum menutupnya.";
            return false;
        }
    }

    function getAHP(criteria = state.criteria, comparisons = state.comparisons) {
        const count = criteria.length;
        if (count < 2) throw new Error("AHP memerlukan setidaknya dua kriteria.");

        const matrix = Array.from({ length: count }, (_, row) =>
            Array.from({ length: count }, (_, column) => row === column ? 1 : 0));
        for (let row = 0; row < count; row++) {
            for (let column = row + 1; column < count; column++) {
                const key = pairKey(criteria[row].id, criteria[column].id);
                const value = Number(comparisons[key] ?? 1);
                if (!isSaatyValue(value) || value <= 0) {
                    throw new Error("Lengkapi semua perbandingan AHP dengan skala Saaty.");
                }
                matrix[row][column] = value;
                matrix[column][row] = 1 / value;
            }
        }

        const columnSums = Array.from({ length: count }, (_, column) =>
            matrix.reduce((sum, row) => sum + row[column], 0));
        const weights = matrix.map((row) =>
            row.reduce((sum, value, column) => sum + value / columnSums[column], 0) / count);
        const weightedSums = matrix.map((row) =>
            row.reduce((sum, value, column) => sum + value * weights[column], 0));
        const lambdaMax = weightedSums.reduce((sum, value, index) => sum + value / weights[index], 0) / count;
        const ci = Math.max(0, (lambdaMax - count) / (count - 1));
        const ri = RI_VALUES[count];
        if (ri === undefined) throw new Error("Nilai RI tersedia untuk 2 sampai 10 kriteria.");
        return { matrix, weights, lambdaMax, ci, ri, cr: ri === 0 ? 0 : ci / ri };
    }

    function getTopsis(criteria = state.criteria, applicants = state.applicants, weights) {
        if (criteria.length === 0 || applicants.length === 0) {
            return { rankings: [], idealPositive: [], idealNegative: [] };
        }
        for (const applicant of applicants) {
            for (const criterion of criteria) {
                const value = applicant.scores[criterion.id];
                if (value === null || !Number.isFinite(value) || value < 0) {
                    throw new Error(`Nilai ${criterion.name} belum lengkap untuk ${applicant.name}.`);
                }
            }
        }

        const denominators = criteria.map((criterion) => Math.sqrt(
            applicants.reduce((sum, applicant) => sum + applicant.scores[criterion.id] ** 2, 0)
        ));
        const weighted = applicants.map((applicant) => criteria.map((criterion, index) => {
            const denominator = denominators[index];
            const normalized = denominator > 0 ? applicant.scores[criterion.id] / denominator : 0;
            return normalized * weights[index];
        }));
        const idealPositive = criteria.map((criterion, index) => {
            const values = weighted.map((row) => row[index]);
            return criterion.type === "cost" ? Math.min(...values) : Math.max(...values);
        });
        const idealNegative = criteria.map((criterion, index) => {
            const values = weighted.map((row) => row[index]);
            return criterion.type === "cost" ? Math.max(...values) : Math.min(...values);
        });
        const rankings = applicants.map((applicant, index) => {
            const distancePositive = Math.sqrt(weighted[index].reduce((sum, value, column) =>
                sum + (value - idealPositive[column]) ** 2, 0));
            const distanceNegative = Math.sqrt(weighted[index].reduce((sum, value, column) =>
                sum + (value - idealNegative[column]) ** 2, 0));
            const denominator = distancePositive + distanceNegative;
            return {
                ...applicant,
                distancePositive,
                distanceNegative,
                preference: denominator > 0 ? distanceNegative / denominator : 0.5
            };
        }).sort((a, b) => b.preference - a.preference || a.name.localeCompare(b.name, "id"));
        rankings.forEach((applicant, index) => { applicant.rank = index + 1; });
        return { rankings, idealPositive, idealNegative };
    }

    function dataAlert(message, type = "info") {
        return `<div class="alert alert-${type}">${escapeHtml(message)}</div>`;
    }

    function renderNavigation() {
        navigation.innerHTML = navigationFor().map(([key, label]) =>
            `<a href="#${key}" data-page="${key}" class="${activePage === key ? "active" : ""}" ${activePage === key ? 'aria-current="page"' : ""}>${label}</a>`
        ).join("");
        const user = currentUser();
        document.querySelector(".backup-actions").hidden = user?.role !== "admin";
        const sessionArea = document.getElementById("session-area");
        sessionArea.innerHTML = user
            ? `<span class="session-name">${escapeHtml(user.name)}</span><span class="role-chip">${user.role === "admin" ? "ADMIN" : "MAHASISWA"}</span>${CLOUD_MODE ? '<button class="button button-quiet button-small" type="button" data-action="refresh-cloud">Perbarui</button>' : ""}<button class="button button-quiet button-small" type="button" data-action="logout">Keluar</button>`
            : `<span class="role-chip">${CLOUD_MODE ? "SUPABASE ONLINE" : "DEMO LOKAL"}</span>`;
    }

    function renderCloudAuth() {
        const notice = `<div class="alert alert-info">Akun dan pengajuan disimpan di database bersama. Gunakan email aktif dan kata sandi yang berbeda dari akun penting lainnya.</div>`;
        if (authView === "register") {
            return `<section class="auth-shell"><article class="auth-card">
                <span class="auth-mark">S</span><span class="eyebrow">AKUN MAHASISWA</span><h1>Daftar akun</h1>
                <p>Buat akun untuk mengirim pengajuan beasiswa dan memantau statusnya.</p>${notice}
                <form id="student-register-form" class="form-stack">
                    <label>Email<input name="email" type="email" autocomplete="email" required></label>
                    <label>Nama lengkap<input name="name" maxlength="120" autocomplete="name" required></label>
                    <label>NIM / nomor mahasiswa<input name="studentId" maxlength="40" required></label>
                    <label>Program / kelas<input name="program" maxlength="120" required></label>
                    <label>Kata sandi<input name="password" type="password" minlength="8" autocomplete="new-password" required></label>
                    <label>Ulangi kata sandi<input name="confirmation" type="password" minlength="8" autocomplete="new-password" required></label>
                    <button class="button button-primary" type="submit">Buat akun mahasiswa</button>
                </form>
                <div class="auth-footnote">Sudah punya akun? <button class="text-link" type="button" data-action="auth-view" data-view="login">Masuk</button></div>
            </article></section>`;
        }

        return `<section class="auth-shell"><article class="auth-card">
            <span class="auth-mark">S</span><span class="eyebrow">SISTEM BEASISWA ONLINE</span><h1>Masuk ke akun</h1>
            <p>Gunakan email dan kata sandi akun Supabase Anda.</p>${notice}
            <form id="login-form" class="form-stack">
                <label>Email<input name="email" type="email" autocomplete="username" required></label>
                <label>Kata sandi<input name="password" type="password" autocomplete="current-password" required></label>
                <button class="button button-primary" type="submit">Masuk</button>
            </form>
            <div class="auth-footnote">Mahasiswa belum punya akun? <button class="text-link" type="button" data-action="auth-view" data-view="register">Daftar di sini</button></div>
            <p class="form-hint">Akun admin dibuat dan diatur oleh pengelola database, bukan melalui pendaftaran mahasiswa.</p>
        </article></section>`;
    }

    function renderAuth() {
        if (CLOUD_MODE) return renderCloudAuth();
        const hasAdmin = state.users.some((user) => user.role === "admin");
        const warning = `<div class="alert alert-warning demo-warning"><strong>Mode demo lokal.</strong> Akun dan data tersimpan di browser ini dan dapat dimanipulasi dari perangkat yang sama. Jangan masukkan kata sandi penting atau gunakan untuk data nyata.</div>`;
        if (!hasAdmin) {
            return `<section class="auth-shell"><article class="auth-card">
                <span class="auth-mark">S</span><span class="eyebrow">PENYIAPAN AWAL</span><h1>Buat akun admin</h1>
                <p>Buat akun admin pertama untuk mengelola kriteria, memverifikasi pengajuan, dan melihat peringkat.</p>${warning}
                <form id="admin-setup-form" class="form-stack">
                    <label>Username admin<input name="username" minlength="3" maxlength="32" autocomplete="username" required></label>
                    <label>Nama admin<input name="name" maxlength="120" autocomplete="name" required></label>
                    <label>Kata sandi<input name="password" type="password" minlength="10" autocomplete="new-password" required><small>Minimal 10 karakter untuk demo ini.</small></label>
                    <label>Ulangi kata sandi<input name="confirmation" type="password" minlength="10" autocomplete="new-password" required></label>
                    <button class="button button-primary" type="submit">Buat akun admin</button>
                </form>
                <p class="auth-footnote">Setelah admin dibuat, mahasiswa dapat membuat akun melalui halaman login.</p>
            </article></section>`;
        }

        if (authView === "register") {
            return `<section class="auth-shell"><article class="auth-card">
                <span class="auth-mark">S</span><span class="eyebrow">AKUN MAHASISWA</span><h1>Daftar akun</h1>
                <p>Buat akun untuk mengirim pengajuan beasiswa dan memantau statusnya.</p>${warning}
                <form id="student-register-form" class="form-stack">
                    <label>Username untuk login<input name="username" minlength="3" maxlength="32" autocomplete="username" required></label>
                    <label>Nama lengkap<input name="name" maxlength="120" autocomplete="name" required></label>
                    <label>NIM / nomor mahasiswa<input name="studentId" maxlength="40" required></label>
                    <label>Program / kelas<input name="program" maxlength="120" required></label>
                    <label>Kata sandi<input name="password" type="password" minlength="10" autocomplete="new-password" required></label>
                    <label>Ulangi kata sandi<input name="confirmation" type="password" minlength="10" autocomplete="new-password" required></label>
                    <button class="button button-primary" type="submit">Buat akun mahasiswa</button>
                </form>
                <div class="auth-footnote">Sudah punya akun? <button class="text-link" type="button" data-action="auth-view" data-view="login">Masuk</button></div>
            </article></section>`;
        }

        return `<section class="auth-shell"><article class="auth-card">
            <span class="auth-mark">S</span><span class="eyebrow">SISTEM BEASISWA</span><h1>Masuk ke akun</h1>
            <p>Gunakan akun admin atau mahasiswa yang sudah terdaftar.</p>${warning}
            <form id="login-form" class="form-stack">
                <label>Username<input name="username" autocomplete="username" required></label>
                <label>Kata sandi<input name="password" type="password" autocomplete="current-password" required></label>
                <button class="button button-primary" type="submit">Masuk</button>
            </form>
            <div class="auth-footnote">Mahasiswa belum punya akun? <button class="text-link" type="button" data-action="auth-view" data-view="register">Daftar di sini</button></div>
        </article></section>`;
    }

    function pageHeading(eyebrow, title, description, action = "") {
        return `<section class="page-heading"><div><span class="eyebrow">${escapeHtml(eyebrow)}</span><h1>${escapeHtml(title)}</h1><p>${escapeHtml(description)}</p></div>${action}</section>`;
    }

    function rankableApplicants() {
        return state.applicants.filter((applicant) =>
            applicant.status === "verified" || applicant.status === "selected");
    }

    function renderDashboard() {
        let ahp = null;
        let result = { rankings: [] };
        let calculationError = "";
        try {
            if (state.criteria.length >= 2) {
                ahp = getAHP();
                result = getTopsis(state.criteria, rankableApplicants(), ahp.weights);
            }
        } catch (error) {
            calculationError = error.message;
        }
        const top = result.rankings[0];
        return `${pageHeading("DASHBOARD", "Seleksi beasiswa, lebih terukur.", "Kelola kriteria, nilai calon penerima, lalu tinjau peringkat AHP-TOPSIS.", '<button class="button button-primary" type="button" data-page="applicants">+ Tambah calon</button>')}
            ${storageError ? `${dataAlert(storageError, "error")}<button class="button button-danger" type="button" data-action="reset-storage">Reset data browser</button>` : ""}
            ${calculationError ? dataAlert(calculationError, "warning") : ""}
            <section class="stats-grid">
                <article class="stat-card"><span class="stat-number">01</span><span class="stat-label">Kriteria aktif</span><strong>${state.criteria.length}</strong><small>Untuk pembobotan dan penilaian</small></article>
                <article class="stat-card"><span class="stat-number">02</span><span class="stat-label">Menunggu verifikasi</span><strong>${state.applicants.filter((item) => item.status === "submitted" || item.status === "revision").length}</strong><small>Pengajuan dari mahasiswa</small></article>
                <article class="stat-card ${ahp && ahp.cr <= 0.1 ? "stat-good" : "stat-warn"}"><span class="stat-number">03</span><span class="stat-label">Konsistensi AHP</span><strong>${ahp ? formatNumber(ahp.cr, 4) : "—"}</strong><small>${ahp ? (ahp.cr <= 0.1 ? "Konsisten · CR ≤ 0,1" : "Perlu tinjau · CR > 0,1") : "Atur perbandingan kriteria"}</small></article>
                <article class="stat-card stat-highlight"><span class="stat-number">04</span><span class="stat-label">Peringkat teratas</span><strong>${escapeHtml(top?.name ?? "Belum ada")}</strong><small>${top ? `Nilai preferensi ${formatNumber(top.preference, 4)}` : "Input calon untuk memulai penilaian"}</small></article>
            </section>
            <section class="content-grid">
                <article class="panel"><div class="panel-heading"><div><span class="eyebrow">ALUR PENILAIAN</span><h2>Mulai dari sini</h2></div></div>
                    <ol class="workflow">
                        <li><span class="step">1</span><div><strong>Pastikan kriteria benar</strong><p>Tinjau jenis benefit/cost dan rubrik pemberian skor.</p></div><button type="button" data-page="criteria">Buka</button></li>
                        <li><span class="step">2</span><div><strong>Masukkan calon penerima</strong><p>Isi data pendaftar dan nilai seluruh kriteria.</p></div><button type="button" data-page="applicants">Buka</button></li>
                        <li><span class="step">3</span><div><strong>Nilai kepentingan kriteria</strong><p>Lengkapi perbandingan AHP dan periksa nilai CR.</p></div><button type="button" data-page="weights">Buka</button></li>
                        <li><span class="step">4</span><div><strong>Tinjau rekomendasi</strong><p>Lihat nilai preferensi, urutan, dan kuota.</p></div><button type="button" data-page="results">Buka</button></li>
                    </ol>
                </article>
                <aside class="notice-card"><span class="notice-icon">i</span><h3>Keputusan tetap di tangan panitia</h3><p>TOPSIS mengurutkan calon berdasarkan data dan bobot yang dimasukkan. Periksa dokumen dan aturan beasiswa sebelum menetapkan penerima.</p>
                    <div class="notice-line"><span>Benefit</span><small>Nilai lebih tinggi lebih baik</small></div><div class="notice-line"><span>Cost</span><small>Nilai lebih rendah lebih baik</small></div>
                </aside>
            </section>
            ${result.rankings.length ? `<section class="panel"><div class="panel-heading"><div><span class="eyebrow">PRATINJAU PERINGKAT</span><h2>Calon dengan nilai tertinggi</h2></div><button class="text-link" type="button" data-page="results">Lihat semua hasil →</button></div>${rankingPreview(result.rankings.slice(0, 5))}</section>` : ""}
            <p class="form-hint">Data disimpan di penyimpanan browser ini saja. Gunakan <strong>Ekspor data</strong> untuk membuat salinan cadangan.</p>`;
    }

    function statusBadge(status) {
        return `<span class="status-badge status-${escapeHtml(status)}">${escapeHtml(STATUS_LABELS[status] ?? "Belum diketahui")}</span>`;
    }

    function renderStudentDashboard() {
        const user = currentUser();
        const applicant = state.applicants.find((item) => item.userId === user.id);
        let ranking = null;
        let rankingError = "";
        if (applicant && (applicant.status === "verified" || applicant.status === "selected")) {
            if (CLOUD_MODE) {
                if (Number.isInteger(applicant.rank) && Number.isFinite(applicant.preference)) {
                    ranking = { rank: applicant.rank, preference: applicant.preference };
                } else {
                    rankingError = "Hasil peringkat belum tersedia. Admin perlu melengkapi data calon dan bobot AHP.";
                }
            } else {
                try {
                    const ahp = getAHP();
                    ranking = getTopsis(state.criteria, rankableApplicants(), ahp.weights).rankings
                        .find((item) => item.id === applicant.id) ?? null;
                } catch (error) {
                    rankingError = error.message;
                }
            }
        }
        const statusText = applicant
            ? applicant.status === "submitted" ? "Pengajuan menunggu pemeriksaan admin."
                : applicant.status === "revision" ? "Admin meminta perbaikan data. Perbarui pengajuan Anda."
                    : applicant.status === "verified" ? "Data sudah diverifikasi dan masuk proses perangkingan."
                        : applicant.status === "selected" ? "Anda ditandai sebagai penerima rekomendasi oleh admin."
                            : "Pengajuan Anda tidak dilanjutkan oleh admin."
            : "Lengkapi pengajuan beasiswa untuk memulai.";
        return `${pageHeading("DASHBOARD MAHASISWA", `Halo, ${user.name}`, "Pantau pengajuan beasiswa dan status pemeriksaannya.")}
            ${dataAlert("Mode demo lokal: akun dan data hanya ada di browser/perangkat ini. Jangan masukkan kata sandi penting atau gunakan untuk data nyata.", "warning")}
            <section class="stats-grid">
                <article class="stat-card"><span class="stat-number">01</span><span class="stat-label">NIM</span><strong>${escapeHtml(user.studentId)}</strong><small>${escapeHtml(user.program)}</small></article>
                <article class="stat-card"><span class="stat-number">02</span><span class="stat-label">Status pengajuan</span><strong class="status-heading">${applicant ? escapeHtml(STATUS_LABELS[applicant.status]) : "Belum mengajukan"}</strong><small>Periksa pembaruan setelah admin meninjau</small></article>
                <article class="stat-card"><span class="stat-number">03</span><span class="stat-label">Peringkat seleksi</span><strong>${ranking ? `#${ranking.rank}` : "—"}</strong><small>${ranking ? `Skor preferensi ${formatNumber(ranking.preference, 4)}` : "Tersedia setelah data diverifikasi"}</small></article>
                <article class="stat-card stat-highlight"><span class="stat-number">04</span><span class="stat-label">Kuota beasiswa</span><strong>${state.quota}</strong><small>Jumlah rekomendasi yang diatur admin</small></article>
            </section>
            <section class="content-grid">
                <article class="panel"><div class="panel-heading"><div><span class="eyebrow">PENGAJUAN SAYA</span><h2>Status pemeriksaan</h2></div></div>
                    ${rankingError ? dataAlert(`Peringkat belum tersedia: ${rankingError}`, "warning") : ""}
                    <div class="student-status-card"><div><strong>${applicant ? "Pengajuan tercatat" : "Belum ada pengajuan"}</strong><p>${statusText}</p></div>${applicant ? statusBadge(applicant.status) : ""}</div>
                    ${applicant?.feedback ? dataAlert(`Catatan admin: ${applicant.feedback}`, applicant.status === "revision" ? "warning" : "info") : ""}
                    ${applicant && ranking ? `<div class="notice-line"><span>Nilai TOPSIS</span><small>${formatNumber(ranking.preference, 4)} · ${ranking.rank <= state.quota ? "dalam kuota sementara" : "di luar kuota sementara"}</small></div>` : ""}
                    <button class="button button-primary" type="button" data-page="student-application">${applicant ? (applicant.status === "submitted" || applicant.status === "revision" ? "Lihat / perbarui pengajuan" : "Lihat pengajuan") : "Isi pengajuan"}</button>
                </article>
                <aside class="notice-card"><span class="notice-icon">i</span><h3>Siapkan data yang benar</h3><p>Masukkan nilai sesuai dokumen pendukung. Admin akan memeriksa data sebelum pengajuan masuk perangkingan.</p>
                    <div class="notice-line"><span>IPK</span><small>Transkrip nilai</small></div>
                    <div class="notice-line"><span>Penghasilan</span><small>Data penghasilan keluarga</small></div>
                    <div class="notice-line"><span>Tanggungan &amp; prestasi</span><small>Dokumen pendukung</small></div>
                </aside>
            </section>`;
    }

    function renderStudentApplication() {
        const user = currentUser();
        const applicant = state.applicants.find((item) => item.userId === user.id);
        const canEdit = !applicant || applicant.status === "submitted" || applicant.status === "revision";
        if (!canEdit) {
            return `${pageHeading("PENGAJUAN SAYA", "Data pengajuan", "Data yang sudah diverifikasi hanya dapat diubah jika admin meminta perbaikan.")}
                <section class="panel"><div class="panel-heading"><div><span class="eyebrow">STATUS</span><h2>${statusBadge(applicant.status)}</h2></div></div>
                    ${applicant.feedback ? dataAlert(`Catatan admin: ${applicant.feedback}`, "info") : ""}
                    <div class="table-wrap"><table><tbody><tr><th>NIM</th><td>${escapeHtml(applicant.code)}</td></tr><tr><th>Nama</th><td>${escapeHtml(applicant.name)}</td></tr><tr><th>Program / kelas</th><td>${escapeHtml(applicant.program || "—")}</td></tr>
                        ${state.criteria.map((criterion) => `<tr><th>${escapeHtml(criterion.name)}</th><td>${formatNumber(applicant.scores[criterion.id], 4)}</td></tr>`).join("")}
                    </tbody></table></div>
                </section>`;
        }

        const scoreFields = state.criteria.map((criterion) => {
            const score = applicant?.scores?.[criterion.id];
            const value = score === null || score === undefined ? "" : escapeHtml(score);
            return `<label>${escapeHtml(criterion.code)} · ${escapeHtml(criterion.name)}
                <input name="score-${criterion.id}" type="number" min="0" step="any" value="${value}" required>
                <small>${criterion.type === "benefit" ? "Benefit · nilai tinggi lebih baik" : "Cost · nilai rendah lebih baik"}</small>
            </label>`;
        }).join("");
        return `${pageHeading("PENGAJUAN SAYA", applicant ? "Perbarui pengajuan" : "Ajukan beasiswa", "Isi data sesuai dokumen pendukung. Admin akan memeriksa sebelum pengajuan dirangking.")}
            ${applicant ? `<div class="student-status-card"><div><strong>Status saat ini</strong><p>${escapeHtml(STATUS_LABELS[applicant.status])}</p></div>${statusBadge(applicant.status)}</div>` : ""}
            ${applicant?.feedback ? dataAlert(`Catatan admin: ${applicant.feedback}`, "warning") : ""}
            <section class="panel form-panel">
                <div class="alert alert-info">Jangan mengarang atau mengubah nilai agar tampak lebih layak. Admin dapat meminta perbaikan jika informasi belum sesuai.</div>
                <form id="student-application-form">
                    <div class="profile-grid">
                        <label>NIM / nomor mahasiswa<input name="studentId" value="${escapeHtml(user.studentId)}" readonly></label>
                        <label>Nama lengkap<input name="name" value="${escapeHtml(user.name)}" readonly></label>
                        <label>Program / kelas<input name="program" value="${escapeHtml(user.program)}" readonly></label>
                    </div>
                    <div class="score-grid">${scoreFields}</div>
                    <p class="form-hint">Masukkan nominal penghasilan dalam rupiah. Skor prestasi harus mengikuti rubrik yang digunakan panitia.</p>
                    <button class="button button-primary" type="submit">${applicant ? "Kirim perbaikan" : "Kirim pengajuan"}</button>
                </form>
            </section>`;
    }

    function typeBadge(type) {
        return `<span class="type-badge type-${type}">${type === "benefit" ? "Benefit" : "Cost"}</span>`;
    }

    function renderCriteria() {
        const rows = state.criteria.map((criterion) => `<tr>
            <td><span class="code-chip">${escapeHtml(criterion.code)}</span></td>
            <td><strong>${escapeHtml(criterion.name)}</strong></td>
            <td>${typeBadge(criterion.type)}</td>
            <td>${criterion.type === "benefit" ? "Semakin tinggi semakin baik" : "Semakin rendah semakin baik"}</td>
            <td><button class="button button-danger button-small" type="button" data-action="delete-criterion" data-id="${criterion.id}" ${state.criteria.length <= 2 ? "disabled title='Sistem memerlukan minimal dua kriteria'" : ""}>Hapus</button></td>
        </tr>`).join("");
        return `${pageHeading("PENGATURAN", "Kriteria penilaian", "Kelola faktor penilaian dan arah preferensi sebelum memulai seleksi.")}
            <section class="content-grid content-grid-wide">
                <article class="panel"><div class="panel-heading"><div><span class="eyebrow">DAFTAR KRITERIA</span><h2>${state.criteria.length} kriteria</h2></div></div>
                    <div class="table-wrap"><table><thead><tr><th>Kode</th><th>Nama kriteria</th><th>Jenis TOPSIS</th><th>Arah penilaian</th><th></th></tr></thead><tbody>${rows}</tbody></table></div>
                </article>
                <aside class="panel form-panel"><span class="eyebrow">TAMBAH FAKTOR</span><h2>Kriteria baru</h2>
                    <form id="criterion-form" class="form-stack">
                        <label>Kode<input name="code" maxlength="20" placeholder="Contoh: C5" required></label>
                        <label>Nama kriteria<input name="name" maxlength="120" placeholder="Nama yang mudah dipahami" required></label>
                        <label>Jenis penilaian<select name="type" required><option value="benefit">Benefit — nilai tinggi lebih baik</option><option value="cost">Cost — nilai rendah lebih baik</option></select></label>
                        <button class="button button-primary" type="submit" ${state.criteria.length >= 10 ? "disabled" : ""}>Simpan kriteria</button>
                    </form>
                    <p class="form-hint">${state.criteria.length >= 10 ? "AHP pada aplikasi ini mendukung maksimal 10 kriteria." : "Penilaian AHP baru akan dimulai dengan nilai setara (1). Nilai setiap calon untuk kriteria baru harus dilengkapi."}</p>
                </aside>
            </section>
            <div class="alert alert-info"><strong>Catatan rubrik:</strong> Tetapkan rubrik angka prestasi bersama pengelola dan gunakan aturan yang sama untuk seluruh calon.</div>`;
    }

    function renderApplicantForm(applicant = null) {
        const scoreFields = state.criteria.map((criterion) => {
            const score = applicant?.scores?.[criterion.id];
            const value = score === null || score === undefined ? "" : escapeHtml(score);
            return `<label>${escapeHtml(criterion.code)} · ${escapeHtml(criterion.name)}
                <input name="score-${criterion.id}" type="number" min="0" step="any" value="${value}" required>
                <small>${criterion.type === "benefit" ? "Benefit · nilai tinggi lebih baik" : "Cost · nilai rendah lebih baik"}</small>
            </label>`;
        }).join("");
        return `<section class="panel form-panel applicant-form">
            <div class="panel-heading"><div><span class="eyebrow">${applicant ? "UBAH DATA" : "PENDAFTAR BARU"}</span><h2>${applicant ? `Edit ${escapeHtml(applicant.name)}` : "Tambah calon"}</h2></div>
                ${applicant ? '<button class="button button-quiet" type="button" data-action="cancel-edit">Batal edit</button>' : ""}
            </div>
            <form id="applicant-form">
                <input type="hidden" name="id" value="${applicant?.id ?? ""}">
                <div class="form-grid">
                    <label>Kode pendaftar<input name="code" maxlength="40" value="${escapeHtml(applicant?.code ?? "")}" placeholder="Contoh: BEA-2026-001" required></label>
                    <label>Nama lengkap<input name="name" maxlength="120" value="${escapeHtml(applicant?.name ?? "")}" required></label>
                    <label>Program / kelas<input name="program" maxlength="120" value="${escapeHtml(applicant?.program ?? "")}" placeholder="Opsional"></label>
                </div>
                <div class="score-grid">${scoreFields}</div>
                <button class="button button-primary" type="submit">${applicant ? "Simpan perubahan" : "Simpan calon"}</button>
            </form>
        </section>`;
    }

    function renderApplicantTable() {
        if (!state.applicants.length) {
            return `<section class="panel empty-state"><h3>Belum ada calon</h3><p>Tambahkan data pendaftar melalui formulir di atas.</p></section>`;
        }
        const headings = state.criteria.map((criterion) => `<th>${escapeHtml(criterion.code)}</th>`).join("");
        const rows = state.applicants.map((applicant) => {
            const statusOptions = APPLICANT_STATUSES.map((status) =>
                `<option value="${status}" ${status === applicant.status ? "selected" : ""}>${escapeHtml(STATUS_LABELS[status])}</option>`
            ).join("");
            return `<tr>
                <td><span class="code-chip">${escapeHtml(applicant.code)}</span></td>
                <td><strong>${escapeHtml(applicant.name)}</strong>${applicant.userId ? '<small class="cell-sub">Akun mahasiswa</small>' : ""}</td>
                <td>${escapeHtml(applicant.program || "—")}</td>
                ${state.criteria.map((criterion) => {
                    const score = applicant.scores[criterion.id];
                    return `<td>${score === null || score === undefined ? '<span class="type-badge type-neutral">Belum diisi</span>' : formatNumber(score, 4)}</td>`;
                }).join("")}
                <td>${statusBadge(applicant.status)}</td>
                <td><form class="review-form" data-review-id="${applicant.id}">
                    <select name="status" aria-label="Status ${escapeHtml(applicant.name)}">${statusOptions}</select>
                    <input name="feedback" maxlength="500" value="${escapeHtml(applicant.feedback ?? "")}" placeholder="Catatan untuk mahasiswa">
                    <button class="button button-secondary button-small" type="submit">Simpan status</button>
                </form></td>
                <td class="action-cell"><button class="text-link" type="button" data-action="edit-applicant" data-id="${applicant.id}">Edit</button><button class="text-danger" type="button" data-action="delete-applicant" data-id="${applicant.id}">Hapus</button></td>
            </tr>`;
        }).join("");
        return `<section class="panel"><div class="panel-heading"><div><span class="eyebrow">DATA TERSIMPAN</span><h2>${state.applicants.length} calon penerima</h2></div></div>
            <div class="table-wrap"><table><thead><tr><th>Kode</th><th>Nama</th><th>Program/Kelas</th>${headings}<th>Status</th><th>Verifikasi admin</th><th>Aksi</th></tr></thead><tbody>${rows}</tbody></table></div></section>`;
    }

    function renderApplicants() {
        const applicant = state.applicants.find((item) => item.id === editingApplicantId) ?? null;
        return `${pageHeading("DASHBOARD ADMIN", "Pengajuan & calon", "Periksa nilai dari mahasiswa, berikan catatan, lalu verifikasi sebelum perhitungan TOPSIS.")}
            ${state.criteria.length < 2 ? dataAlert("Tambahkan minimal dua kriteria sebelum menginput calon.", "error") : renderApplicantForm(applicant)}
            ${renderApplicantTable()}`;
    }

    function saatyLabel(value) {
        const labels = [
            [1 / 9, "1/9"], [1 / 8, "1/8"], [1 / 7, "1/7"], [1 / 6, "1/6"],
            [1 / 5, "1/5"], [1 / 4, "1/4"], [1 / 3, "1/3"], [1 / 2, "1/2"],
            [1, "1"], [2, "2"], [3, "3"], [4, "4"], [5, "5"], [6, "6"], [7, "7"], [8, "8"], [9, "9"]
        ];
        return labels.find(([number]) => Math.abs(number - value) < 1e-7)?.[1] ?? "1";
    }

    function renderWeights() {
        if (state.criteria.length < 2) {
            return `${pageHeading("PEMBOBOTAN KRITERIA", "Analytical Hierarchy Process", "AHP memerlukan setidaknya dua kriteria.")}${dataAlert("Tambahkan minimal dua kriteria untuk menghitung bobot AHP.", "error")}`;
        }
        const ahp = getAHP();
        const pairs = [];
        for (let i = 0; i < state.criteria.length; i++) {
            for (let j = i + 1; j < state.criteria.length; j++) {
                const first = state.criteria[i];
                const second = state.criteria[j];
                const key = pairKey(first.id, second.id);
                const current = Number(state.comparisons[key] ?? 1);
                const options = SAATY_VALUES.map((value) =>
                    `<option value="${value}" ${Math.abs(value - current) < 1e-7 ? "selected" : ""}>${saatyLabel(value)}</option>`
                ).join("");
                pairs.push(`<label class="comparison-row"><span class="comparison-names"><strong>${escapeHtml(first.code)} · ${escapeHtml(first.name)}</strong><small>dibandingkan dengan</small><strong>${escapeHtml(second.code)} · ${escapeHtml(second.name)}</strong></span>
                    <select name="pair-${key}" aria-label="Perbandingan ${escapeHtml(first.name)} dan ${escapeHtml(second.name)}">${options}</select>
                </label>`);
            }
        }
        const weights = state.criteria.map((criterion, index) => `<div class="weight-item">
            <div><span>${escapeHtml(criterion.code)}</span><strong>${escapeHtml(criterion.name)}</strong></div><b>${formatPercent(ahp.weights[index])}</b>
            <div class="weight-bar"><i style="width:${Math.min(100, ahp.weights[index] * 100)}%"></i></div>
        </div>`).join("");
        return `${pageHeading("PEMBOBOTAN KRITERIA", "Analytical Hierarchy Process", "Bandingkan kepentingan setiap pasangan kriteria. Nilai kebalikan diterapkan otomatis.")}
            <section class="content-grid content-grid-wide weights-layout">
                <article class="panel"><div class="panel-heading"><div><span class="eyebrow">PERBANDINGAN BERPASANGAN</span><h2>Skala Saaty 1–9</h2></div></div>
                    <div class="scale-legend"><span>1 = sama penting</span><span>3 = sedikit lebih penting</span><span>5 = jelas lebih penting</span><span>7 = sangat jelas</span><span>9 = mutlak lebih penting</span><span>Nilai di bawah 1 = kebalikan</span></div>
                    <form id="comparison-form"><div class="comparison-list">${pairs.join("")}</div><button class="button button-primary" type="submit">Simpan perbandingan</button></form>
                </article>
                <aside class="panel ahp-summary"><span class="eyebrow">HASIL PEMBOBOTAN</span><h2>Bobot prioritas</h2>
                    <div class="cr-meter ${ahp.cr <= 0.1 ? "consistent" : "inconsistent"}"><span>Consistency Ratio</span><strong>${formatNumber(ahp.cr, 4)}</strong><small>${ahp.cr <= 0.1 ? "Konsisten · batas ≤ 0,1" : "Belum konsisten · tinjau perbandingan"}</small></div>
                    <div class="weight-list">${weights}</div>
                    <div class="formula-note">CI = (λ maks − n) / (n − 1) · CR = CI / RI<br>λ maks: ${formatNumber(ahp.lambdaMax, 4)} · CI: ${formatNumber(ahp.ci, 4)} · RI: ${formatNumber(ahp.ri, 2)}</div>
                </aside>
            </section>
            ${ahp.cr > 0.1 ? dataAlert("Matriks belum konsisten. Tinjau kembali penilaian berpasangan; peringkat TOPSIS sebelum CR ≤ 0,1 bersifat sementara.", "warning") : ""}`;
    }

    function rankingPreview(rankings) {
        return `<div class="table-wrap"><table><thead><tr><th>Urutan</th><th>Calon</th><th>Program/Kelas</th><th>Nilai preferensi</th></tr></thead><tbody>
            ${rankings.map((item) => `<tr><td><span class="rank-badge ${item.rank === 1 ? "rank-first" : ""}">${item.rank}</span></td><td><strong>${escapeHtml(item.name)}</strong><small class="cell-sub">${escapeHtml(item.code)}</small></td><td>${escapeHtml(item.program || "—")}</td><td><strong>${formatNumber(item.preference, 4)}</strong></td></tr>`).join("")}
        </tbody></table></div>`;
    }

    function renderResults() {
        if (state.criteria.length < 2) {
            return `${pageHeading("PERANGKINGAN ALTERNATIF", "Hasil TOPSIS", "Lengkapi kriteria dan bobot AHP sebelum melihat hasil.")}${dataAlert("Tambahkan minimal dua kriteria untuk menjalankan perhitungan.", "error")}`;
        }
        const ahp = getAHP();
        const eligibleApplicants = rankableApplicants();
        if (!eligibleApplicants.length) {
            return `${pageHeading("PERANGKINGAN ALTERNATIF", "Hasil TOPSIS", "Hanya calon yang sudah diverifikasi admin yang masuk peringkat.")}<section class="panel empty-state"><h3>Belum ada calon terverifikasi</h3><p>Periksa pengajuan pada menu Calon Penerima dan ubah status menjadi Terverifikasi.</p><button class="button button-primary" type="button" data-page="applicants">Periksa pengajuan</button></section>`;
        }
        const result = getTopsis(state.criteria, eligibleApplicants, ahp.weights);
        const quota = Math.min(state.quota, 500);
        const headings = state.criteria.map((criterion) => `<th>${escapeHtml(criterion.code)}</th>`).join("");
        const rows = result.rankings.map((candidate) => {
            const selected = candidate.rank <= quota;
            return `<tr class="${selected ? "quota-row" : ""}">
                <td><span class="rank-badge ${candidate.rank === 1 ? "rank-first" : ""}">${candidate.rank}</span></td>
                <td><strong>${escapeHtml(candidate.name)}</strong><small class="cell-sub">${escapeHtml(candidate.code)}</small></td>
                <td>${escapeHtml(candidate.program || "—")}</td>
                ${state.criteria.map((criterion) => `<td>${formatNumber(candidate.scores[criterion.id], 4)}</td>`).join("")}
                <td>${formatNumber(candidate.distancePositive, 4)}</td><td>${formatNumber(candidate.distanceNegative, 4)}</td>
                <td><strong class="preference">${formatNumber(candidate.preference, 4)}</strong></td>
                <td><span class="type-badge ${selected ? "type-benefit" : "type-neutral"}">${selected ? "Dalam kuota" : "Di luar kuota"}</span></td>
            </tr>`;
        }).join("");
        const ideals = state.criteria.map((criterion, index) => `<tr>
            <td><strong>${escapeHtml(criterion.code)}</strong> · ${escapeHtml(criterion.name)}</td>
            <td>${criterion.type === "benefit" ? "Benefit" : "Cost"}</td>
            <td>${formatNumber(result.idealPositive[index], 6)}</td><td>${formatNumber(result.idealNegative[index], 6)}</td>
        </tr>`).join("");
        const weightLines = state.criteria.map((criterion, index) => `<div class="notice-line"><span>${escapeHtml(criterion.code)} · ${escapeHtml(criterion.name)}</span><small>${formatPercent(ahp.weights[index])}</small></div>`).join("");
        return `${pageHeading("PERANGKINGAN ALTERNATIF", "Hasil TOPSIS", "Urutan dihitung dari kedekatan calon dengan solusi ideal positif dan jaraknya dari solusi ideal negatif.", '<button class="button button-primary no-print" type="button" data-action="print">Cetak / Simpan PDF</button>')}
            ${ahp.cr > 0.1 ? dataAlert(`CR ${formatNumber(ahp.cr, 4)} melebihi 0,1. Hasil berikut bersifat sementara; tinjau kembali perbandingan AHP.`, "warning") : ""}
            <section class="panel">
                <div class="results-toolbar no-print"><div><span class="eyebrow">KUOTA BEASISWA</span><h2>${result.rankings.length} calon diperingkat</h2></div>
                    <form id="quota-form" class="quota-form"><label for="quota">Jumlah penerima</label><input id="quota" name="quota" type="number" min="1" max="500" value="${quota}" required><button class="button button-secondary" type="submit">Terapkan</button></form>
                </div>
                <div class="print-only print-meta">Kuota: ${quota} · CR AHP: ${formatNumber(ahp.cr, 4)} · Dicetak: ${new Date().toLocaleString("id-ID")}</div>
                <div class="table-wrap"><table class="results-table"><thead><tr><th>Peringkat</th><th>Kode &amp; nama calon</th><th>Program/Kelas</th>${headings}<th>D+</th><th>D−</th><th>Preferensi</th><th>Status kuota</th></tr></thead><tbody>${rows}</tbody></table></div>
                <div class="results-footnote">* Penanda kuota hanya simulasi berdasarkan urutan. Penetapan penerima tetap memerlukan verifikasi dan persetujuan panitia.</div>
            </section>
            <section class="content-grid content-grid-wide">
                <article class="panel"><div class="panel-heading"><div><span class="eyebrow">SOLUSI IDEAL</span><h2>Nilai terbobot</h2></div></div>
                    <div class="table-wrap"><table><thead><tr><th>Kriteria</th><th>Arah</th><th>A⁺ ideal positif</th><th>A⁻ ideal negatif</th></tr></thead><tbody>${ideals}</tbody></table></div>
                </article>
                <aside class="notice-card"><span class="eyebrow">BOBOT AHP</span><h3>Bobot yang digunakan</h3>${weightLines}
                    <div class="cr-inline">CR ${formatNumber(ahp.cr, 4)} ${ahp.cr <= 0.1 ? "· konsisten" : "· belum konsisten"}</div>
                </aside>
            </section>`;
    }

    function render() {
        let user = currentUser();
        if (user && !navigationFor(user).some(([key]) => key === activePage)) {
            activePage = user.role === "admin" ? "dashboard" : "student";
        }
        renderNavigation();
        if (CLOUD_MODE && cloudLoading) {
            app.innerHTML = `${pageHeading("SUPABASE", "Menghubungkan aplikasi", "Memuat akun dan data beasiswa dari database bersama.")}`;
            return;
        }
        if (CLOUD_MODE && cloudLoadError) {
            app.innerHTML = `${pageHeading("KONEKSI DATABASE", "Data online belum dapat dimuat", "Periksa koneksi Supabase, konfigurasi, dan kebijakan akses database.")}${dataAlert(cloudLoadError, "error")}
                <button class="button button-primary" type="button" data-action="retry-cloud">Coba lagi</button>
                ${supabaseClient ? '<button class="button button-quiet" type="button" data-action="logout">Keluar</button>' : ""}`;
            return;
        }
        if (storageError) {
            app.innerHTML = `${pageHeading("PEMULIHAN DATA", "Data browser perlu dipulihkan", "Data yang tersimpan tidak valid. Impor file cadangan yang benar atau reset data lokal untuk memulai ulang.")}
                ${dataAlert(storageError, "error")}
                <button class="button button-primary" type="button" data-action="choose-import">Pilih file cadangan</button>
                <button class="button button-danger" type="button" data-action="reset-storage">Reset data browser</button>`;
            return;
        }
        if (!user) {
            app.innerHTML = renderAuth();
            if (persistenceWarning) app.insertAdjacentHTML("afterbegin", dataAlert(persistenceWarning, "warning"));
            return;
        }
        try {
            const adminViews = {
                dashboard: renderDashboard,
                criteria: renderCriteria,
                applicants: renderApplicants,
                weights: renderWeights,
                results: renderResults
            };
            const studentViews = {
                student: renderStudentDashboard,
                "student-application": renderStudentApplication
            };
            const views = user.role === "admin" ? adminViews : studentViews;
            app.innerHTML = views[activePage]();
            if (persistenceWarning) app.insertAdjacentHTML("afterbegin", dataAlert(persistenceWarning, "warning"));
        } catch (error) {
            app.innerHTML = `${pageHeading("PERHITUNGAN", "Belum dapat menghitung hasil", "Periksa kembali data calon dan kriteria yang dimasukkan.")}${dataAlert(error.message, "warning")}`;
        }
    }

    function readFormNumber(formData, name, label) {
        const raw = formData.get(name);
        if (typeof raw !== "string" || raw.trim() === "") throw new Error(`${label} wajib diisi.`);
        const number = Number(raw);
        if (!Number.isFinite(number) || number < 0) throw new Error(`${label} harus berupa angka nol atau lebih.`);
        return number;
    }

    function handleCriterionSubmit(form) {
        if (currentUser()?.role !== "admin") throw new Error("Hanya admin yang dapat mengubah kriteria.");
        const formData = new FormData(form);
        const code = String(formData.get("code") ?? "").trim().toUpperCase();
        const name = String(formData.get("name") ?? "").trim();
        const type = String(formData.get("type") ?? "");
        if (!/^[A-Z0-9_-]{1,20}$/.test(code)) throw new Error("Kode hanya boleh berisi huruf, angka, tanda hubung, atau garis bawah.");
        if (!name || name.length > 120) throw new Error("Nama kriteria wajib diisi, maksimal 120 karakter.");
        if (!["benefit", "cost"].includes(type)) throw new Error("Jenis kriteria tidak valid.");
        if (state.criteria.length >= 10) throw new Error("Maksimal ada 10 kriteria untuk perhitungan AHP.");
        if (state.criteria.some((criterion) => criterion.code.toUpperCase() === code)) throw new Error("Kode kriteria tersebut sudah digunakan.");

        const next = clone(state);
        const id = next.nextId++;
        const criterion = { id, code, name, type };
        next.criteria.push(criterion);
        for (const existing of next.criteria) {
            if (existing.id !== id) next.comparisons[pairKey(existing.id, id)] = 1;
        }
        for (const applicant of next.applicants) applicant.scores[id] = null;
        commit(next, "Kriteria ditambahkan. Lengkapi nilai calon dan tinjau bobot AHP.");
    }

    function handleAdminApplicantSubmit(form) {
        if (currentUser()?.role !== "admin") throw new Error("Hanya admin yang dapat mengubah data penilaian.");
        const formData = new FormData(form);
        const id = Number(formData.get("id") || 0);
        const code = String(formData.get("code") ?? "").trim();
        const name = String(formData.get("name") ?? "").trim();
        const program = String(formData.get("program") ?? "").trim();
        if (!code || code.length > 40) throw new Error("Kode pendaftar wajib diisi, maksimal 40 karakter.");
        if (!name || name.length > 120) throw new Error("Nama wajib diisi, maksimal 120 karakter.");
        if (program.length > 120) throw new Error("Program/kelas maksimal 120 karakter.");
        if (state.applicants.some((item) => item.code.toLowerCase() === code.toLowerCase() && item.id !== id)) {
            throw new Error("Kode pendaftar tersebut sudah digunakan.");
        }

        const scores = {};
        for (const criterion of state.criteria) {
            scores[criterion.id] = readFormNumber(formData, `score-${criterion.id}`, criterion.name);
            if (criterion.code === "C1" && scores[criterion.id] > 4) {
                throw new Error("Nilai IPK tidak boleh lebih dari 4,00.");
            }
        }
        const next = clone(state);
        if (id) {
            const target = next.applicants.find((item) => item.id === id);
            if (!target) throw new Error("Data calon yang akan diubah tidak ditemukan.");
            Object.assign(target, { code, name, program, scores });
        } else {
            next.applicants.push({
                id: next.nextId++,
                code,
                name,
                program,
                scores,
                userId: null,
                status: "verified",
                feedback: ""
            });
        }
        editingApplicantId = null;
        commit(next, id ? "Data calon diperbarui." : "Calon penerima ditambahkan.");
    }

    function handleStudentApplicationSubmit(form) {
        const user = currentUser();
        if (user?.role !== "student") throw new Error("Hanya akun mahasiswa yang dapat mengirim pengajuan.");
        const existing = state.applicants.find((item) => item.userId === user.id);
        if (existing && !["submitted", "revision"].includes(existing.status)) {
            throw new Error("Pengajuan yang sudah diverifikasi tidak dapat diubah. Hubungi admin bila perlu perbaikan.");
        }

        const formData = new FormData(form);
        const scores = {};
        for (const criterion of state.criteria) {
            scores[criterion.id] = readFormNumber(formData, `score-${criterion.id}`, criterion.name);
            if (criterion.code === "C1" && scores[criterion.id] > 4) {
                throw new Error("Nilai IPK tidak boleh lebih dari 4,00.");
            }
        }
        const next = clone(state);
        const application = existing
            ? next.applicants.find((item) => item.userId === user.id)
            : { id: next.nextId++, userId: user.id };
        Object.assign(application, {
            code: user.studentId,
            name: user.name,
            program: user.program,
            scores,
            status: "submitted",
            feedback: ""
        });
        if (!existing) next.applicants.push(application);
        commit(next, existing ? "Perbaikan pengajuan dikirim untuk diperiksa admin." : "Pengajuan berhasil dikirim ke admin.");
    }

    function handleReviewSubmit(form) {
        if (currentUser()?.role !== "admin") throw new Error("Hanya admin yang dapat memverifikasi pengajuan.");
        const applicantId = Number(form.getAttribute("data-review-id"));
        const formData = new FormData(form);
        const status = String(formData.get("status") ?? "");
        const feedback = String(formData.get("feedback") ?? "").trim();
        if (!APPLICANT_STATUSES.includes(status)) throw new Error("Status pengajuan tidak valid.");
        if (feedback.length > 500) throw new Error("Catatan admin maksimal 500 karakter.");
        const next = clone(state);
        const applicant = next.applicants.find((item) => item.id === applicantId);
        if (!applicant) throw new Error("Pengajuan tidak ditemukan.");
        if (status === "selected" && !["verified", "selected"].includes(applicant.status)) {
            throw new Error("Verifikasi data calon sebelum menetapkannya sebagai rekomendasi.");
        }
        if (status === "verified" || status === "selected") {
            const missingCriterion = next.criteria.find((criterion) => {
                const score = applicant.scores[criterion.id];
                return score === null || score === undefined || !Number.isFinite(score) || score < 0;
            });
            if (missingCriterion) throw new Error(`Lengkapi nilai ${missingCriterion.name} sebelum memverifikasi calon.`);
        }
        applicant.status = status;
        applicant.feedback = feedback;
        commit(next, `Status ${applicant.name} diperbarui menjadi ${STATUS_LABELS[status]}.`);
    }

    async function handleAuthSubmit(form) {
        if (CLOUD_MODE) {
            return handleCloudAuthSubmit(form);
        }
        const formId = form.getAttribute("id");
        const formData = new FormData(form);
        const password = String(formData.get("password") ?? "");
        const confirmation = String(formData.get("confirmation") ?? "");
        if (password.length < 10) throw new Error("Kata sandi harus memiliki minimal 10 karakter.");
        if (password !== confirmation && formId !== "login-form") throw new Error("Konfirmasi kata sandi tidak sama.");

        if (formId === "login-form") return handleLogin(form);
        if (formId === "admin-setup-form") {
            if (state.users.some((user) => user.role === "admin")) throw new Error("Akun admin sudah dibuat.");
            const username = validateUsername(String(formData.get("username") ?? ""));
            const name = String(formData.get("name") ?? "").trim();
            if (!name || name.length > 120) throw new Error("Nama admin wajib diisi, maksimal 120 karakter.");
            return createAccount({ username, name, password, role: "admin" });
        }
        if (formId === "student-register-form") {
            const username = validateUsername(String(formData.get("username") ?? ""));
            const name = String(formData.get("name") ?? "").trim();
            const studentId = String(formData.get("studentId") ?? "").trim();
            const program = String(formData.get("program") ?? "").trim();
            if (!name || name.length > 120) throw new Error("Nama wajib diisi, maksimal 120 karakter.");
            if (!studentId || studentId.length > 40) throw new Error("NIM wajib diisi, maksimal 40 karakter.");
            if (!program || program.length > 120) throw new Error("Program/kelas wajib diisi, maksimal 120 karakter.");
            if (state.users.some((user) => user.role === "student" && user.studentId.toLowerCase() === studentId.toLowerCase())) {
                throw new Error("NIM tersebut sudah terdaftar.");
            }
            return createAccount({ username, name, password, role: "student", studentId, program });
        }
    }

    async function handleCloudAuthSubmit(form) {
        const formId = form.getAttribute("id");
        if (formId === "login-form") return handleLogin(form);
        if (formId !== "student-register-form") throw new Error("Form autentikasi Supabase tidak dikenal.");

        const formData = new FormData(form);
        const email = String(formData.get("email") ?? "").trim().toLowerCase();
        const name = String(formData.get("name") ?? "").trim();
        const studentId = String(formData.get("studentId") ?? "").trim();
        const program = String(formData.get("program") ?? "").trim();
        const password = String(formData.get("password") ?? "");
        const confirmation = String(formData.get("confirmation") ?? "");
        if (!email || email.length > 254) throw new Error("Masukkan email yang valid.");
        if (!name || name.length > 120) throw new Error("Nama lengkap wajib diisi, maksimal 120 karakter.");
        if (!studentId || studentId.length > 40) throw new Error("NIM wajib diisi, maksimal 40 karakter.");
        if (!program || program.length > 120) throw new Error("Program/kelas wajib diisi, maksimal 120 karakter.");
        if (password.length < 8) throw new Error("Kata sandi harus memiliki minimal 8 karakter.");
        if (password !== confirmation) throw new Error("Konfirmasi kata sandi tidak sama.");

        const { data, error } = await supabaseClient.auth.signUp({
            email,
            password,
            options: {
                data: { full_name: name, student_id: studentId, program }
            }
        });
        if (error) throw new Error(error.message);
        if (data.session) {
            try {
                await refreshCloudState();
            } catch (error) {
                cloudLoadError = error.message;
                render();
                throw error;
            }
            activePage = "student";
            window.history.replaceState(null, "", "#student");
            render();
            showToast("Akun dibuat dan Anda berhasil masuk.");
        } else {
            authView = "login";
            render();
            showToast("Pendaftaran berhasil. Periksa email untuk konfirmasi, lalu masuk.");
        }
    }

    function handleComparisonSubmit(form) {
        if (currentUser()?.role !== "admin") throw new Error("Hanya admin yang dapat mengubah bobot AHP.");
        const formData = new FormData(form);
        const next = clone(state);
        for (let i = 0; i < next.criteria.length; i++) {
            for (let j = i + 1; j < next.criteria.length; j++) {
                const key = pairKey(next.criteria[i].id, next.criteria[j].id);
                const value = Number(formData.get(`pair-${key}`));
                if (!isSaatyValue(value)) throw new Error("Nilai perbandingan tidak sesuai skala Saaty.");
                next.comparisons[key] = value;
            }
        }
        const result = getAHP(next.criteria, next.comparisons);
        commit(next, `Perbandingan disimpan. CR = ${formatNumber(result.cr, 4)}${result.cr <= 0.1 ? " (konsisten)." : " (belum konsisten)."}`);
    }

    function handleQuotaSubmit(form) {
        if (currentUser()?.role !== "admin") throw new Error("Hanya admin yang dapat mengubah kuota.");
        const formData = new FormData(form);
        const quota = Number(formData.get("quota"));
        if (!Number.isInteger(quota) || quota < 1 || quota > 500) throw new Error("Kuota harus antara 1 sampai 500.");
        const next = clone(state);
        next.quota = quota;
        commit(next, "Jumlah kuota diperbarui.");
    }

    function exportData() {
        if (currentUser()?.role !== "admin") throw new Error("Cadangan data hanya dapat dibuat oleh admin.");
        const backup = {
            application: "SPK Beasiswa AHP-TOPSIS",
            version: STORAGE_VERSION,
            exportedAt: new Date().toISOString(),
            state
        };
        const blob = new Blob([JSON.stringify(backup, null, 2)], { type: "application/json" });
        const url = URL.createObjectURL(blob);
        const link = document.createElement("a");
        link.href = url;
        link.download = `cadangan-spk-beasiswa-${new Date().toISOString().slice(0, 10)}.json`;
        link.click();
        window.setTimeout(() => URL.revokeObjectURL(url), 1000);
        showToast("File cadangan berhasil dibuat.");
    }

    async function importData(file) {
        if (currentUser()?.role !== "admin") throw new Error("Hanya admin yang dapat memulihkan data.");
        if (!file) return;
        if (file.size > 5 * 1024 * 1024) throw new Error("Ukuran file cadangan maksimal 5 MB.");
        const parsed = JSON.parse(await file.text());
        if (CLOUD_MODE) {
            if (state.applicants.length) {
                throw new Error("Impor data lama hanya tersedia sebelum ada pendaftar di database online agar data aktif tidak tertimpa.");
            }
            const source = parsed.state ?? parsed;
            const sanitized = {
                ...source,
                users: [],
                applicants: (source.applicants ?? []).map((applicant) => ({
                    ...applicant,
                    userId: null,
                    status: applicant.status ?? (applicant.userId ? "submitted" : "verified"),
                    feedback: applicant.feedback ?? ""
                }))
            };
            const imported = migrateState(sanitized);
            const baseId = Math.max(state.nextId, imported.nextId);
            const applicants = imported.applicants.map((applicant, index) => ({
                ...applicant,
                id: baseId + index,
                userId: null,
                rank: null,
                preference: null
            }));
            const next = {
                ...imported,
                nextId: baseId + applicants.length,
                applicants,
                users: []
            };
            if (!window.confirm("Impor awal akan mengatur kriteria dan menambahkan calon ke database bersama. Lanjutkan?")) return;
            await commitCloud(next, "Data lama berhasil ditambahkan ke database bersama.");
            return;
        }
        const imported = migrateState(parsed.state ?? parsed);
        if (!window.confirm("Impor akan mengganti data yang tersimpan di browser ini. Lanjutkan?")) return;
        const saved = persistState(imported);
        state = imported;
        storageError = "";
        editingApplicantId = null;
        activePage = "dashboard";
        sessionStorage.removeItem(SESSION_KEY);
        render();
        showToast(saved ? "Data dipulihkan. Silakan masuk kembali." : persistenceWarning, !saved);
    }

    function handleAction(button) {
        const action = button.dataset.action;
        if (action === "logout") return logout();
        if (action === "retry-cloud") return initializeApp();
        if (action === "refresh-cloud") {
            return refreshCloudState().then(() => {
                cloudLoadError = "";
                render();
                showToast("Data online berhasil diperbarui.");
            }).catch((error) => {
                cloudLoadError = error.message;
                render();
                showToast(`Pembaruan gagal: ${error.message}`, true);
            });
        }
        if (action === "auth-view") {
            authView = button.dataset.view === "register" ? "register" : "login";
            return render();
        }
        if (action === "export") return exportData();
        if (action === "choose-import") {
            if (currentUser()?.role !== "admin") throw new Error("Hanya admin yang dapat memulihkan data.");
            return importInput.click();
        }
        if (action === "print") return window.print();
        if (action === "edit-applicant" || action === "delete-applicant" ||
            action === "delete-criterion" || action === "reset-storage") {
            if (currentUser()?.role !== "admin") throw new Error("Aksi ini hanya tersedia untuk admin.");
        }
        if (action === "cancel-edit") {
            editingApplicantId = null;
            return render();
        }
        if (action === "reset-storage") {
            if (!window.confirm("Hapus data SPK yang tersimpan di browser ini dan mulai dari data awal? Pastikan sudah membuat cadangan bila diperlukan.")) return;
            try {
                localStorage.removeItem(STORAGE_KEY);
                persistentStorageAvailable = true;
                persistenceWarning = "";
            } catch {
                persistentStorageAvailable = false;
                persistenceWarning = "Penyimpanan lokal tidak tersedia. Data hanya ada selama tab terbuka; ekspor cadangan sebelum menutupnya.";
            }
            state = freshState();
            sessionStorage.removeItem(SESSION_KEY);
            storageError = "";
            editingApplicantId = null;
            activePage = "dashboard";
            render();
            return showToast("Data browser direset ke pengaturan awal.");
        }
        if (action === "edit-applicant") {
            editingApplicantId = Number(button.dataset.id);
            activePage = "applicants";
            return render();
        }
        if (action === "delete-applicant") {
            if (!window.confirm("Hapus data calon ini?")) return;
            const next = clone(state);
            next.applicants = next.applicants.filter((item) => item.id !== Number(button.dataset.id));
            if (editingApplicantId === Number(button.dataset.id)) editingApplicantId = null;
            return commit(next, "Data calon dihapus.");
        }
        if (action === "delete-criterion") {
            if (state.criteria.length <= 2) return showToast("Sistem memerlukan minimal dua kriteria.", true);
            if (!window.confirm("Hapus kriteria ini? Nilai terkait dan perbandingannya juga akan dihapus.")) return;
            const id = Number(button.dataset.id);
            const next = clone(state);
            next.criteria = next.criteria.filter((criterion) => criterion.id !== id);
            for (const applicant of next.applicants) delete applicant.scores[id];
            for (const key of Object.keys(next.comparisons)) {
                if (key.split(":").map(Number).includes(id)) delete next.comparisons[key];
            }
            return commit(next, "Kriteria dan nilai terkait dihapus.");
        }
    }

    app.addEventListener("click", async (event) => {
        const pageButton = event.target.closest("[data-page]");
        if (pageButton) {
            event.preventDefault();
            navigate(pageButton.dataset.page);
            return;
        }
        const actionButton = event.target.closest("[data-action]");
        if (!actionButton) return;
        try {
            await handleAction(actionButton);
        } catch (error) {
            showToast(error.message, true);
        }
    });

    document.querySelector(".topbar").addEventListener("click", (event) => {
        const pageButton = event.target.closest("[data-page]");
        if (!pageButton) return;
        event.preventDefault();
        navigate(pageButton.dataset.page);
    });

    window.addEventListener("popstate", () => {
        const page = window.location.hash.slice(1);
        if (navigationFor().some(([key]) => key === page)) {
            activePage = page;
            editingApplicantId = null;
            render();
        }
    });

    app.addEventListener("submit", async (event) => {
        event.preventDefault();
        try {
            const formId = event.target.getAttribute("id");
            if (!currentUser()) {
                await handleAuthSubmit(event.target);
            } else if (formId === "criterion-form") {
                await handleCriterionSubmit(event.target);
            } else if (formId === "applicant-form") {
                await handleAdminApplicantSubmit(event.target);
            } else if (formId === "student-application-form") {
                await handleStudentApplicationSubmit(event.target);
            } else if (formId === "comparison-form") {
                await handleComparisonSubmit(event.target);
            } else if (formId === "quota-form") {
                await handleQuotaSubmit(event.target);
            } else if (event.target.hasAttribute("data-review-id")) {
                await handleReviewSubmit(event.target);
            }
        } catch (error) {
            showToast(error.message, true);
        }
    });

    document.querySelector(".backup-actions").addEventListener("click", (event) => {
        if (event.target.closest('[data-action="export"]')) {
            try { exportData(); } catch (error) { showToast(`Ekspor gagal: ${error.message}`, true); }
        }
        if (event.target.closest('[data-action="choose-import"]')) importInput.click();
    });

    document.getElementById("session-area").addEventListener("click", async (event) => {
        const button = event.target.closest("[data-action]");
        if (!button) return;
        try {
            await handleAction(button);
        } catch (error) {
            showToast(error.message, true);
        }
    });

    importInput.addEventListener("change", async () => {
        try {
            await importData(importInput.files?.[0]);
        } catch (error) {
            showToast(`Impor gagal: ${error.message}`, true);
        } finally {
            importInput.value = "";
        }
    });

    initializeApp();
})();
