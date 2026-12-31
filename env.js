import 'dotenv/config';

const getEnvValue = (key) =>{
    const value = process.env[key];
    return value;
}

const getGeminiKey = () =>{
    const values = {
        gemini_api_key: getEnvValue('GEMINI_API_KEY'),
        gemini_model: getEnvValue('GEMINI_AI_MODEL')
    }
    return values;
}

export const evn = {
    mongo_user: process.env.MONGODB_DB_NAME
}